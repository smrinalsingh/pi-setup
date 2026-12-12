// Agent → hub WebSocket connection (DESIGN.md §6.2, §8.4): first-frame auth, ready, ping/idle timeout,
// close codes and reconnect backoff. No pi imports.
import type { HubPinMismatchError } from "./hub-tls.ts";
import { HubTunnelError } from "./hub-tunnel.ts";
import { HubWebSocket, type HubSocketTunnel } from "./hub-websocket.ts";
import { cleanHubText, type ConnState } from "./status.ts";

export const BACKOFF_S = [1, 2, 5, 10, 30];
export const JITTER = 0.2;

/** Delay before reconnect attempt `attempt` (0-based): 1, 2, 5, 10, 30 s, ±20 % jitter. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
	const base = BACKOFF_S[Math.min(Math.max(0, attempt), BACKOFF_S.length - 1)] * 1000;
	return Math.round(base * (1 - JITTER + 2 * JITTER * random()));
}

/** Close codes after which retrying cannot help. */
const FATAL: Record<number, ConnState> = { 4401: "unauthorized", 4403: "revoked", 4409: "replaced", 4426: "unsupported" };

const FATAL_TEXT: Record<number, string> = {
	4401: "hub rejected this device (4401 unauthorized)",
	4403: "device was revoked on the hub (4403)",
	4409: "replaced by a newer connection for this session (4409)",
	4426: "hub does not support protocol v1 (4426)",
};

type Msg = { t?: string; [key: string]: unknown };
export type ByeReason = "off" | "shutdown" | "detach" | "idle" | "quit";
type HubSocket = Pick<WebSocket, "readyState" | "onopen" | "onmessage" | "onclose" | "addEventListener" | "send" | "close"> & {
	pinError?: HubPinMismatchError;
	tunnelError?: HubTunnelError;
	awaitingTunnelUpgrade?: boolean;
};

export type HubConnectionOptions = {
	url: string;
	hubPin?: string;
	tunnel?: HubSocketTunnel;
	/** Builds the first frame; called on every (re)connect. */
	auth: () => object;
	onReady: (msg: Msg) => void;
	/** Every hub frame after `ready` except `pong`. */
	onMessage: (msg: Msg) => void;
	onState: (state: ConnState, code?: number) => void;
	pingMs?: number;
	idleMs?: number;
	connectTimeoutMs?: number;
	delay?: (attempt: number) => number;
	WebSocketImpl?: new (url: string, hubPin?: string, tunnel?: HubSocketTunnel) => HubSocket;
	timers?: ConnectionTimers;
};

export type ConnectionTimers = {
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (handle: unknown) => void;
	setInterval: (fn: () => void, ms: number) => unknown;
	clearInterval: (handle: unknown) => void;
};

const OPEN = 1;
const CLOSED = 3;

const unref = <T>(t: T): T => {
	(t as { unref?: () => void })?.unref?.();
	return t;
};

/** Node timers, unref'd so a reconnect loop never keeps pi alive. */
const nodeTimers: ConnectionTimers = {
	setTimeout: (fn, ms) => unref(setTimeout(fn, ms)),
	clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
	setInterval: (fn, ms) => unref(setInterval(fn, ms)),
	clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export class HubConnection {
	opts: HubConnectionOptions;
	timers: ConnectionTimers;
	state: ConnState = "detached";
	lastError: string | undefined;
	pinError?: HubPinMismatchError;
	tunnelError?: HubTunnelError;
	ws: HubSocket | undefined;
	/** Incremented whenever a socket is abandoned, so its late events are ignored. */
	gen = 0;
	attempt = 0;
	stopped = false;
	opened = false;
	retryTimer: unknown;
	connectTimer: unknown;
	idleTimer: unknown;
	pingTimer: unknown;

	constructor(opts: HubConnectionOptions) {
		this.opts = opts;
		this.timers = opts.timers ?? nodeTimers;
	}

	get ready(): boolean {
		return this.state === "connected" && this.ws?.readyState === OPEN;
	}

	start(): void {
		this.stopped = false;
		this.attempt = 0;
		this.open();
	}

	/** Sends a frame if connected; otherwise drops it (the next snapshot corrects the hub). */
	send(frame: object): boolean {
		if (!this.ready) return false;
		try {
			this.ws!.send(JSON.stringify(frame));
			return true;
		} catch {
			return false;
		}
	}

	/** Sends `bye` when connected, closes, and waits briefly for the close handshake so the frame is flushed. */
	async stop(bye?: ByeReason): Promise<void> {
		this.stopped = true;
		this.clearTimers();
		const ws = this.ws;
		const wasReady = this.ready;
		this.gen++;
		this.ws = undefined;
		this.state = "detached";
		if (!ws) return;
		if (bye && wasReady) {
			try {
				ws.send(JSON.stringify({ t: "bye", reason: bye }));
			} catch {}
		}
		await new Promise<void>((resolve) => {
			if (ws.readyState === CLOSED) return resolve();
			const t = this.timers.setTimeout(resolve, 500);
			ws.addEventListener("close", () => {
				this.timers.clearTimeout(t);
				resolve();
			});
			try {
				ws.close(1000);
			} catch {
				this.timers.clearTimeout(t);
				resolve();
			}
		});
	}

	setState(state: ConnState, code?: number): void {
		this.state = state;
		this.opts.onState(state, code);
	}

	clearTimers(): void {
		const t = this.timers;
		if (this.retryTimer !== undefined) t.clearTimeout(this.retryTimer);
		if (this.connectTimer !== undefined) t.clearTimeout(this.connectTimer);
		if (this.idleTimer !== undefined) t.clearTimeout(this.idleTimer);
		if (this.pingTimer !== undefined) t.clearInterval(this.pingTimer);
		this.retryTimer = this.connectTimer = this.idleTimer = this.pingTimer = undefined;
	}

	open(): void {
		if (this.stopped) return;
		this.clearTimers();
		const gen = ++this.gen;
		this.opened = false;
		this.pinError = this.tunnelError = undefined;
		this.setState(this.attempt ? "retrying" : "connecting");
		const { url, hubPin, tunnel, WebSocketImpl } = this.opts;
		let ws: HubSocket;
		try {
			const protocol = new URL(url).protocol;
			if (protocol !== "ws:" && protocol !== "wss:") throw new Error("hub socket URL must be ws:// or wss://");
			if (WebSocketImpl) ws = new WebSocketImpl(url, hubPin, tunnel);
			else if (protocol === "wss:" || hubPin !== undefined || tunnel !== undefined) ws = new HubWebSocket(url, hubPin, tunnel);
			else ws = new WebSocket(url);
		} catch (err) {
			this.lastError = `cannot open ${this.opts.url}: ${(err as Error).message}`;
			return this.retry();
		}
		this.ws = ws;
		this.connectTimer = this.timers.setTimeout(() => {
			if (gen !== this.gen) return;
			if (tunnel && ws.awaitingTunnelUpgrade) this.tunnelError = HubTunnelError.upgradeTimeout(tunnel.url);
			this.drop(this.tunnelError?.message ?? `could not connect to ${url}`);
		}, this.opts.connectTimeoutMs ?? 10_000);
		ws.onopen = () => {
			if (gen !== this.gen) return;
			this.opened = true;
			if (this.connectTimer !== undefined) this.timers.clearTimeout(this.connectTimer);
			this.connectTimer = undefined;
			this.touch();
			try {
				ws.send(JSON.stringify(this.opts.auth()));
			} catch (err) {
				this.drop(`auth failed: ${(err as Error).message}`);
			}
		};
		ws.onmessage = (ev) => {
			if (gen !== this.gen) return;
			this.touch();
			let msg: Msg;
			try {
				msg = JSON.parse(String(ev.data));
			} catch {
				return;
			}
			if (!msg || typeof msg !== "object") return;
			if (msg.t === "ready") {
				if (this.state === "connected") return;
				this.attempt = 0;
				this.setState("connected");
				this.pingTimer = this.timers.setInterval(() => this.send({ t: "ping" }), this.opts.pingMs ?? 20_000);
				this.opts.onReady(msg);
			} else if (msg.t !== "pong" && this.state === "connected") {
				this.opts.onMessage(msg);
			}
		};
		ws.onclose = (ev) => {
			if (gen !== this.gen) return;
			this.closed(ev.code, ev.reason, ws.pinError, ws.tunnelError);
		};
	}

	closed(code: number, reason: string, pinError?: HubPinMismatchError, tunnelError?: HubTunnelError): void {
		this.ws = undefined;
		this.clearTimers();
		if (this.stopped) return;
		const fatal = FATAL[code];
		if (fatal) {
			this.stopped = true;
			this.lastError = FATAL_TEXT[code];
			return this.setState(fatal, code);
		}
		this.pinError = pinError;
		this.tunnelError = tunnelError;
		if (tunnelError) this.lastError = tunnelError.message;
		else if (!this.opened) this.lastError = pinError?.message ?? `could not connect to ${this.opts.url}`;
		else {
			// The close reason comes from the hub and ends up in the terminal (/rc status).
			const why = cleanHubText(reason, 123);
			this.lastError = `connection closed (${code}${why ? ` ${why}` : ""})`;
		}
		this.retry();
	}

	/** Abandons the current socket (no data, connect timeout) and retries. */
	drop(reason: string): void {
		const ws = this.ws;
		this.gen++;
		this.ws = undefined;
		this.lastError = reason;
		this.clearTimers();
		try {
			ws?.close();
		} catch {}
		if (!this.stopped) this.retry();
	}

	retry(): void {
		if (this.stopped) return;
		const delay = (this.opts.delay ?? backoffDelay)(this.attempt++);
		this.setState("retrying");
		this.retryTimer = this.timers.setTimeout(() => this.open(), delay);
	}

	touch(): void {
		if (this.idleTimer !== undefined) this.timers.clearTimeout(this.idleTimer);
		const idle = this.opts.idleMs ?? 45_000;
		this.idleTimer = this.timers.setTimeout(() => this.drop(`no data from the hub for ${Math.round(idle / 1000)} s`), idle);
	}
}
