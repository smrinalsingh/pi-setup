// HTTP/1.1 WebSocket upgrade for pinned agents and the daemon's bounded frame reader.
import { request, type ClientRequest } from "node:http";
import type { Duplex } from "node:stream";
import { HubPinMismatchError, pinnedHubRequest } from "./hub-tls.ts";
import { HubTunnelError, type DeviceTunnelCredentials } from "./hub-tunnel.ts";
import { maskedClientFrame, ServerFrames } from "./websocket-frames.mjs";
import { websocketUpgrade } from "./websocket-upgrade.ts";
const utf8 = new TextDecoder("utf-8", { fatal: true });
const AGENT_FRAME_LIMIT = 8 * 1024 * 1024;
const CLOSE_TIMEOUT_MS = 400;

export type HubSocketTunnel = { url: string; credentials: DeviceTunnelCredentials };

export class HubWebSocket extends EventTarget {
	readyState = 0;
	pinError?: HubPinMismatchError;
	tunnelError?: HubTunnelError;
	awaitingTunnelUpgrade = false;
	onopen: ((ev: Event) => void) | null = null;
	onmessage: ((ev: MessageEvent) => void) | null = null;
	onclose: ((ev: CloseEvent) => void) | null = null;
	protected get frameLimit(): number { return AGENT_FRAME_LIMIT; }
	protected get writeLimit(): number { return AGENT_FRAME_LIMIT; }
	private receivedClose?: { code: number; reason: string };
	private req: ClientRequest;
	private socket?: Duplex;
	private handshake?: AbortController;
	private closeTimer?: ReturnType<typeof setTimeout>;
	private frames = new ServerFrames((op: number, data: Buffer) => this.incoming(op, data), () => this.frameLimit);

	constructor(address: string, hubPin?: string, tunnel?: HubSocketTunnel) {
		super();
		const url = new URL(address);
		const upgrade = websocketUpgrade();
		if (url.protocol === "wss:") {
			url.protocol = "https:";
			this.handshake = new AbortController();
			this.awaitingTunnelUpgrade = !!tunnel;
			this.req = pinnedHubRequest(url, hubPin, { ...upgrade.options, signal: this.handshake.signal }, tunnel ? {
				...tunnel,
				onUpgrade: () => { this.awaitingTunnelUpgrade = false; },
			} : undefined);
		} else if (url.protocol === "ws:" && hubPin === undefined && tunnel === undefined) {
			url.protocol = "http:";
			this.req = request(url, { ...upgrade.options, agent: false });
		} else {
			throw new Error("only an unpinned ws:// or pinned wss:// hub is supported");
		}
		this.req.on("error", (err) => {
			if (this.readyState === 3) return;
			if (err instanceof HubPinMismatchError) this.pinError = err;
			if (err instanceof HubTunnelError) this.tunnelError = err;
			this.closed();
		});
		this.req.on("response", (res) => {
			res.destroy();
			this.closed();
		});
		this.req.once("upgrade", (res, socket, head) => {
			if (this.readyState !== 0 || !upgrade.accepts(res)) {
				socket.destroy();
				return this.closed();
			}
			this.socket = socket;
			this.readyState = 1;
			const consume = (data: Buffer) => {
				if (this.readyState === 1 || this.readyState === 2) {
					try { this.frames.push(data); }
					catch {
						// A failed frame cannot be resumed, even to parse a Close reply.
						socket.off("data", consume);
						this.close(4400);
					}
				}
			};
			socket.on("error", (err) => {
				if (err instanceof HubTunnelError) this.tunnelError = err;
				socket.destroy();
			});
			socket.on("close", () => { clearTimeout(this.closeTimer); this.closed(); });
			socket.on("end", () => { if (!this.receivedClose) socket.destroy(); });
			socket.on("data", consume);
			this.onopen?.(new Event("open"));
			consume(head);
		});
		this.req.end();
	}

	incoming(op: number, data: Buffer): boolean {
		if (op === 8) {
			if (data.length === 1) throw new Error("invalid close frame");
			const code = data.length ? data.readUInt16BE(0) : 1005;
			if (data.length && !(code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code) || code >= 3000 && code <= 4999)) {
				throw new Error("invalid close code");
			}
			this.receivedClose = { code, reason: utf8.decode(data.subarray(2)) };
			if (this.readyState === 1) this.beginClose(data);
			// Only end the writable side after both Close frames, letting any reply flush.
			this.socket!.end();
			// Act on a credential refusal now, not when the peer eventually closes TCP.
			this.closed();
			return false;
		}
		if (op === 9 && !this.write(10, data)) return false;
		if (op === 1 && this.readyState === 1) {
			const text = utf8.decode(data);
			this.acceptText(text);
			this.onmessage?.(new MessageEvent("message", { data: text }));
		}
		return this.readyState === 1 || this.readyState === 2;
	}

	protected acceptText(_text: string): void {}

	private write(op: number, payload: string | Buffer, len = Buffer.byteLength(payload)): boolean {
		const socket = this.socket!;
		const off = len < 126 ? 2 : len < 65536 ? 4 : 10;
		const size = off + 4 + len;
		if (socket.destroyed || !socket.writable || socket.writableLength + size > this.writeLimit) {
			this.readyState = 2;
			socket.destroy();
			return false;
		}
		socket.write(maskedClientFrame(op, typeof payload === "string" ? Buffer.from(payload) : payload)); // `false` means queued.
		return true;
	}

	send(text: string): void {
		const len = Buffer.byteLength(text);
		if (this.readyState !== 1 || len > this.frameLimit) throw new Error("frame too large or socket not open");
		if (!this.write(1, text, len)) throw new Error("hub WebSocket write rejected: socket unavailable or write queue full");
	}

	close(code = 1000): void {
		if (this.readyState >= 2) return;
		if (!this.socket) {
			this.readyState = 2;
			this.handshake?.abort();
			this.req.destroy();
			return this.closed();
		}
		const b = Buffer.alloc(2);
		b.writeUInt16BE(code);
		this.beginClose(b);
	}

	private beginClose(payload: Buffer): void {
		this.readyState = 2;
		if (this.write(8, payload)) {
			this.closeTimer = setTimeout(() => this.socket!.destroy(), CLOSE_TIMEOUT_MS);
			this.closeTimer.unref();
		}
	}

	private closed(): void {
		if (this.readyState === 3) return;
		this.awaitingTunnelUpgrade = false;
		this.readyState = 3;
		const ev = new CloseEvent("close", this.receivedClose ?? { code: 1006 });
		this.onclose?.(ev);
		this.dispatchEvent(ev);
	}
}
