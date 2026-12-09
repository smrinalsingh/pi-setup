// The outer WebSocket admits credential holders and carries one inner TLS stream (DESIGN.md §26.2, §26.4).
import { createHash, createHmac } from "node:crypto";
import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { Duplex } from "node:stream";
import { normalizePairingTicket } from "./config.ts";
import { cleanHubText } from "./status.ts";
import { maskedClientFrame, ServerFrames } from "./websocket-frames.mjs";
import { websocketUpgrade } from "./websocket-upgrade.ts";

const INBOUND_LIMIT = 1024 * 1024;
const OUTBOUND_LIMIT = 64 * 1024;
const PING_MS = 30_000;
const IDLE_MS = 75_000;
const CLOSE_MS = 400;
const EMPTY = Buffer.alloc(0);
const utf8 = new TextDecoder("utf-8", { fatal: true });
type Callback = (error?: Error | null) => void;

export type DeviceTunnelCredentials = { deviceId: string; token: string };
export type TunnelCredentials = DeviceTunnelCredentials | { ticket: string };
export type HubTunnelTarget = { url: string; credentials: TunnelCredentials };

export function tunnelProof(credentials: TunnelCredentials, ts = Math.floor(Date.now() / 1000)): string {
	const pairing = "ticket" in credentials;
	const secret = pairing ? normalizePairingTicket(credentials.ticket) : credentials.token;
	if (!secret) throw new Error(pairing ? "invalid pairing ticket" : "missing device token");
	// The hub stores the hex digest; the HMAC key is its ASCII text, not the digest bytes.
	const key = createHash("sha256").update(secret).digest("hex");
	const message = pairing ? `pi-tunnel/v1|p|${ts}` : `pi-tunnel/v1|d|${credentials.deviceId}|${ts}`;
	const mac = createHmac("sha256", key).update(message).digest("base64url");
	return pairing ? `p1.${ts}.${mac}` : `d1.${credentials.deviceId}.${ts}.${mac}`;
}

export class HubTunnelError extends Error {
	static unreachable(detail: string, address?: string): HubTunnelError {
		const endpoint = address === undefined ? "" : ` (${cleanHubText(address)})`;
		return new HubTunnelError(`could not reach the hub tunnel: ${cleanHubText(detail)}${endpoint}`);
	}

	static upgradeTimeout(address: string): HubTunnelError {
		return HubTunnelError.unreachable("WebSocket upgrade timed out", address);
	}
}

class HubTunnel extends Duplex {
	private socket: Duplex;
	private frames = new ServerFrames((op: number, data: Buffer) => this.incoming(op, data), () => INBOUND_LIMIT, 2, () => this.touch());
	private ping: NodeJS.Timeout;
	private idle?: NodeJS.Timeout;
	private closeReply?: Buffer;
	private pendingWrite?: { resume: () => void; callback: Callback };

	constructor(socket: Duplex, head: Buffer) {
		super();
		this.socket = socket;
		this.ping = setInterval(() => this.control(9, EMPTY), PING_MS).unref();
		this.touch();
		socket.pause();
		if (head.length) socket.unshift(head);
		socket.on("data", (data: Buffer) => {
			try { this.frames.push(data); }
			catch (err) { this.fail((err as Error).message); }
		});
		socket.on("error", (err) => this.fail(err.message));
		socket.on("end", () => this.fail("socket ended"));
		socket.on("close", () => this.fail("socket closed"));
	}

	private touch(): void {
		clearTimeout(this.idle);
		this.idle = setTimeout(() => this.fail("no frames received for 75 s"), IDLE_MS).unref();
	}

	private fail(detail: string): void {
		if (!this.destroyed) this.destroy(HubTunnelError.unreachable(detail));
	}

	private control(op: number, data: Buffer): boolean {
		// Pings/Pongs must not grow an unbounded queue while application writes wait for drain.
		if (!this.socket.writable || this.socket.writableLength >= 2 * OUTBOUND_LIMIT) {
			this.fail("socket write queue unavailable");
			return false;
		}
		this.socket.write(maskedClientFrame(op, data));
		return true;
	}

	private incoming(op: number, data: Buffer): boolean {
		if (op === 8) {
			if (data.length === 1) throw new Error("invalid close frame");
			const code = data.length ? data.readUInt16BE(0) : undefined;
			if (code !== undefined && !(code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code) || code >= 3000 && code <= 4999)) {
				throw new Error("invalid close code");
			}
			utf8.decode(data.subarray(2)); // Validate the reason but do not log it; the proxy can echo the proof.
			this.closeReply = data;
			this.fail(`WebSocket closed${code === undefined ? "" : ` (${code})`}`);
			return false;
		}
		if (op === 9) return this.control(10, data);
		// ServerFrames reuses its message buffer. Pause the socket at the readable high water mark.
		if (op === 2 && data.length && !this.push(Buffer.from(data))) this.socket.pause();
		return !this.destroyed;
	}

	_read(): void { this.socket.resume(); }

	_write(data: Buffer, _encoding: BufferEncoding, callback: Callback): void {
		let offset = 0;
		const resume = () => {
			this.pendingWrite = undefined;
			if (!this.socket.writable) return callback(HubTunnelError.unreachable("socket is not writable"));
			while (offset < data.length) {
				const end = Math.min(offset + OUTBOUND_LIMIT, data.length);
				const frame = maskedClientFrame(2, data.subarray(offset, end));
				offset = end;
				if (!this.socket.write(frame)) {
					this.pendingWrite = { resume, callback };
					this.socket.once("drain", resume);
					return;
				}
			}
			callback();
		};
		resume();
	}

	_final(callback: Callback): void {
		this.closeReply = EMPTY;
		callback();
		this.destroy();
	}

	_destroy(error: Error | null, callback: Callback): void {
		clearInterval(this.ping);
		clearTimeout(this.idle);
		if (this.pendingWrite) {
			const pending = this.pendingWrite;
			this.pendingWrite = undefined;
			this.socket.off("drain", pending.resume);
			pending.callback(error ?? HubTunnelError.unreachable("socket closed during write"));
		}
		if (this.closeReply && this.socket.writable) {
			const timer = setTimeout(() => this.socket.destroy(), CLOSE_MS).unref();
			this.socket.once("close", () => clearTimeout(timer));
			this.socket.end(maskedClientFrame(8, this.closeReply), () => this.socket.destroy());
		} else {
			this.socket.destroy();
		}
		callback(error);
	}
}

export function openHubTunnel({ url: address, credentials }: HubTunnelTarget, signal?: AbortSignal): Promise<Duplex> {
	return new Promise((resolve, reject) => {
		const url = new URL(address);
		const secure = url.protocol === "wss:";
		if (!secure && url.protocol !== "ws:") throw HubTunnelError.unreachable("expected a ws:// or wss:// URL", address);
		url.protocol = secure ? "https:" : "http:";
		const upgrade = websocketUpgrade();
		const options = {
			...upgrade.options, agent: false as const, signal,
			headers: { ...upgrade.options.headers, "X-Pi-Tunnel": tunnelProof(credentials) },
		};
		// Require outer CA verification even when Node's default is disabled. Keep hostname verification and SNI.
		const req = secure ? requestHttps(url, { ...options, rejectUnauthorized: true }) : requestHttp(url, options);
		req.on("error", (err) => {
			if (err.name === "AbortError") {
				reject(signal?.reason?.name === "TimeoutError" ? HubTunnelError.upgradeTimeout(address) : err);
			} else reject(HubTunnelError.unreachable(err.message, address));
		});
		req.once("response", (res) => {
			res.destroy(); // Never follow redirects or read a proxy's error page.
			const status = `HTTP ${res.statusCode} on WebSocket upgrade`;
			const detail = res.statusCode === 403
				? `${status}; the hub tunnel refused the connection (credential refused, too many attempts, or proxy policy)`
				: status;
			reject(HubTunnelError.unreachable(detail, address));
		});
		req.once("upgrade", (res, socket, head) => {
			if (!upgrade.accepts(res)) {
				socket.destroy();
				return reject(HubTunnelError.unreachable("invalid WebSocket upgrade response", address));
			}
			resolve(new HubTunnel(socket, head));
		});
		req.end();
	});
}
