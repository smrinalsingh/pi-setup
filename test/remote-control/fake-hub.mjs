// TEST ONLY: a tiny stand-in for the Pi Remote hub's agent listener (DESIGN.md §6), built on node:http and
// a minimal RFC 6455 text-frame server. Records every frame it receives and can send `cmd` / `viewers` frames.
// Not a reference implementation: no limits, no rate limiting, one fixed device token per pairing.
// `features` is what `ready` advertises; `hub.subs()` and `hub.seen()` list the negotiated ops received.
// Like the real agent listener (DESIGN.md §3.2) it refuses any request carrying an `Origin` header (403) and
// any POST that is not `Content-Type: application/json` (415), and records every request's headers in
// `hub.requests`, so tests can prove the agent sends neither an Origin nor another content type.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Server as HttpsServer } from "node:https";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const normCode = (c) => String(c ?? "").toUpperCase().replace(/[\s-]/g, "");

function encodeFrame(opcode, payload) {
	const len = payload.length;
	const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
	if (len >= 126 && len < 65536) {
		head[0] = 0x80 | opcode;
		head[1] = 126;
		head.writeUInt16BE(len, 2);
	} else if (len >= 65536) {
		head[0] = 0x80 | opcode;
		head[1] = 127;
		head.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([head, payload]);
}

class Peer {
	constructor(hub, socket) {
		this.hub = hub;
		this.socket = socket;
		this.buf = Buffer.alloc(0);
		this.parts = [];
		this.frames = [];
		this.authed = false;
		this.closed = false;
		this.closeCode = undefined;
		this.authTimer = setTimeout(() => this.close(4401, "no auth"), hub.authTimeoutMs);
		socket.on("data", (d) => this.onData(d));
		socket.on("close", () => this.onClosed());
		socket.on("error", () => {});
	}

	onData(chunk) {
		this.buf = Buffer.concat([this.buf, chunk]);
		while (this.buf.length >= 2) {
			const b0 = this.buf[0];
			const b1 = this.buf[1];
			let len = b1 & 0x7f;
			let off = 2;
			if (len === 126) {
				if (this.buf.length < 4) return;
				len = this.buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (this.buf.length < 10) return;
				len = Number(this.buf.readBigUInt64BE(2));
				off = 10;
			}
			const masked = (b1 & 0x80) !== 0;
			const need = off + (masked ? 4 : 0) + len;
			if (this.buf.length < need) return;
			let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
			if (masked) {
				const mask = this.buf.subarray(off, off + 4);
				payload = Buffer.from(payload.map((x, i) => x ^ mask[i % 4]));
			} else {
				// RFC 6455: client frames must be masked.
				return this.close(1002, "unmasked");
			}
			this.buf = this.buf.subarray(need);
			this.onFrame(b0 & 0x0f, (b0 & 0x80) !== 0, payload);
		}
	}

	onFrame(opcode, fin, payload) {
		if (opcode === 0x8) {
			const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
			this.hub.events.push({ type: "client-close", code, peer: this });
			if (!this.closed) this.close(code === 1005 ? 1000 : code);
			return;
		}
		if (opcode === 0x9) return this.write(0xa, payload);
		if (opcode === 0xa) return;
		if (opcode === 0x1 || opcode === 0x0) {
			this.parts.push(payload);
			if (!fin) return;
			const text = Buffer.concat(this.parts).toString("utf8");
			this.parts = [];
			let msg;
			try {
				msg = JSON.parse(text);
			} catch {
				return this.close(4400, "bad json");
			}
			this.onMessage(msg);
		}
	}

	onMessage(msg) {
		this.hub.received.set(msg, { at: Date.now(), peer: this });
		this.frames.push(msg);
		this.hub.frames.push(msg);
		this.hub.notify();
		if (!this.authed) {
			clearTimeout(this.authTimer);
			if (msg.t !== "auth") return this.close(4401, "auth first");
			if (msg.v !== 1) return this.close(4426, "version");
			const dev = this.hub.devices.get(msg.deviceId);
			if (!dev || dev.token !== msg.token) return this.close(4401, "unauthorized");
			this.authed = true;
			this.deviceId = msg.deviceId;
			this.sid = `${msg.deviceId}:${msg.session?.id}`;
			for (const p of this.hub.peers) if (p !== this && p.sid === this.sid && !p.closed) p.close(4409, "replaced");
			this.send({ t: "ready", hub: { name: this.hub.name, version: "0.0.0-test" }, viewers: this.hub.viewers, features: this.hub.features });
			return;
		}
		// hub.silent simulates a hub that stops answering (for idle-timeout tests).
		if (msg.t === "ping") return this.hub.silent ? undefined : this.send({ t: "pong" });
		if (msg.t === "reply") {
			const waiter = this.hub.pending.get(msg.reqId);
			if (waiter) {
				this.hub.pending.delete(msg.reqId);
				waiter(msg);
			}
		}
	}

	write(opcode, payload) {
		if (this.closed && opcode !== 0x8) return;
		try {
			this.socket.write(encodeFrame(opcode, payload));
		} catch {}
	}

	send(obj) {
		this.write(0x1, Buffer.from(JSON.stringify(obj)));
	}

	close(code = 1000, reason = "") {
		if (this.closed) return;
		this.closed = true;
		this.closeCode = code;
		clearTimeout(this.authTimer);
		const body = Buffer.alloc(2 + Buffer.byteLength(reason));
		body.writeUInt16BE(code, 0);
		body.write(reason, 2);
		this.write(0x8, body);
		setTimeout(() => this.socket.end(), 50);
	}

	onClosed() {
		this.closed = true;
		clearTimeout(this.authTimer);
		this.hub.peers.delete(this);
		this.hub.events.push({ type: "socket-closed", peer: this });
		this.hub.notify();
	}
}

/**
 * startFakeHub({ port, name, codes, devices }) → hub. `codes` are pairing codes accepted once each.
 * hub.frames: every JSON frame received from any agent, in order. hub.waitFor(pred, ms) resolves with the
 * first frame matching pred (searching from hub.mark(), i.e. frames since the last mark).
 */
export async function startFakeHub({ port = 0, name = "Test Hub", codes = [], devices = new Map(), authTimeoutMs = 5000,
	features = ["shells", "files"], serverFor = createServer } = {}) {
	const hub = {
		name,
		features,
		authTimeoutMs,
		codes: new Set(codes.map(normCode)),
		// deviceId → { token, name }; pass a previous hub's map to simulate a restart that keeps devices.
		devices,
		peers: new Set(),
		frames: [],
		// frame → { at: receive time, peer }
		received: new WeakMap(),
		events: [],
		http: [],
		requests: [],
		pending: new Map(),
		viewers: 0,
		silent: false,
		cursor: 0,
		waiters: new Set(),
		notify() {
			for (const w of [...hub.waiters]) w();
		},
	};

	const readBody = (req) =>
		new Promise((resolve) => {
			let data = "";
			req.on("data", (c) => (data += c));
			req.on("end", () => resolve(data));
		});
	const json = (res, status, body) => {
		res.writeHead(status, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};

	const isJson = (req) => String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() === "application/json";
	const record = (req, kind) => {
		hub.requests.push({ kind, method: req.method, path: new URL(req.url, "http://x").pathname, headers: { ...req.headers } });
		hub.notify();
	};

	const server = serverFor(async (req, res) => {
		const url = new URL(req.url, "http://x");
		record(req, "http");
		if (req.headers.origin !== undefined) return json(res, 403, { error: "forbidden" });
		if (req.method === "POST" && !isJson(req)) return json(res, 415, { error: "unsupported_media_type" });
		if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true, name: hub.name, v: 1, version: "0.0.0-test" });
		if (req.method === "POST" && (url.pathname === "/pair" || url.pathname === "/unpair")) {
			let body;
			try {
				body = JSON.parse(await readBody(req));
			} catch {
				return json(res, 400, { error: "bad_request" });
			}
			hub.http.push({ path: url.pathname, body });
			hub.notify();
			if (url.pathname === "/pair") {
				const code = normCode(body.code);
				if (!hub.codes.has(code)) return json(res, 403, { error: "invalid_code" });
				hub.codes.delete(code);
				const deviceId = `d_${randomBytes(6).toString("hex")}`;
				const token = randomBytes(32).toString("base64url");
				hub.devices.set(deviceId, { token, name: body.name, body });
				return json(res, 200, { deviceId, token, hubName: hub.name });
			}
			const dev = hub.devices.get(body.deviceId);
			if (!dev || dev.token !== body.token) return json(res, 403, { error: "unauthorized" });
			hub.devices.delete(body.deviceId);
			for (const p of hub.peers) if (p.deviceId === body.deviceId) p.close(4403, "revoked");
			return json(res, 200, { ok: true });
		}
		json(res, 404, { error: "not_found" });
	});

	server.on("upgrade", (req, socket) => {
		const url = new URL(req.url, "http://x");
		const key = req.headers["sec-websocket-key"];
		record(req, "upgrade");
		if (req.headers.origin !== undefined) {
			socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		if (url.pathname !== "/agent" || !key) {
			socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
			return;
		}
		const accept = createHash("sha1").update(key + GUID).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		const peer = new Peer(hub, socket);
		hub.peers.add(peer);
		hub.events.push({ type: "socket-open", peer });
		hub.notify();
	});

	const sockets = new Set();
	server.on("connection", (s) => {
		sockets.add(s);
		s.on("close", () => sockets.delete(s));
	});

	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	hub.port = server.address().port;
	hub.url = `${server instanceof HttpsServer ? "https" : "http"}://127.0.0.1:${hub.port}`;

	/** Frames since the last mark(). */
	hub.mark = () => (hub.cursor = hub.frames.length);
	hub.since = () => hub.frames.slice(hub.cursor);
	hub.authed = () => [...hub.peers].filter((p) => p.authed && !p.closed);
	hub.waitFor = (pred, ms = 10_000, label = "frame") =>
		hub.until(() => hub.frames.slice(hub.cursor).find(pred), ms, label);
	/** Resolves when check() returns a truthy value (re-checked on every hub event). */
	hub.until = (check, ms = 10_000, label = "condition") =>
		new Promise((resolve, reject) => {
			const hit = check();
			if (hit) return resolve(hit);
			const w = () => {
				const v = check();
				if (v) {
					clearTimeout(t);
					hub.waiters.delete(w);
					resolve(v);
				}
			};
			const t = setTimeout(() => {
				hub.waiters.delete(w);
				reject(new Error(`timeout waiting for ${label}`));
			}, ms);
			hub.waiters.add(w);
		});
	/** Sends a cmd to the newest authed agent socket and resolves with its reply. */
	hub.cmd = (cmd, ms = 30_000) => {
		const peer = hub.authed().at(-1);
		if (!peer) return Promise.reject(new Error("no agent connected"));
		const reqId = `r${randomBytes(4).toString("hex")}`;
		return new Promise((resolve, reject) => {
			const t = setTimeout(() => {
				hub.pending.delete(reqId);
				reject(new Error(`timeout waiting for reply to ${cmd.t}`));
			}, ms);
			hub.pending.set(reqId, (msg) => {
				clearTimeout(t);
				resolve(msg);
			});
			peer.send({ t: "cmd", reqId, cmd });
		});
	};
	/** `subs` ops received (from any socket), oldest first; `.at(-1)?.subs` is the hub's current value. */
	hub.subs = () => hub.frames.filter((f) => f.t === "subs");
	hub.seen = () => hub.frames.filter((f) => f.t === "seen");
	hub.setViewers = (n) => {
		hub.viewers = n;
		for (const p of hub.authed()) p.send({ t: "viewers", n });
	};
	hub.closeAll = (code, reason = "") => {
		for (const p of hub.authed()) p.close(code, reason);
	};
	hub.stop = () =>
		new Promise((resolve) => {
			for (const p of hub.peers) clearTimeout(p.authTimer);
			for (const s of sockets) s.destroy();
			server.close(() => resolve());
		});
	return hub;
}

// CLI: node test/remote-control/fake-hub.mjs [port] [CODE...]
if (import.meta.url === `file://${process.argv[1]}`) {
	const [port, ...codes] = process.argv.slice(2);
	const hub = await startFakeHub({ port: Number(port) || 18377, codes: codes.length ? codes : ["TEST-K7QF"] });
	console.log(`fake hub on ${hub.url}, codes: ${[...hub.codes].join(", ")}`);
	setInterval(() => {
		while (hub.frames.length > hub.cursor) console.log(JSON.stringify(hub.frames[hub.cursor++]).slice(0, 300));
	}, 200);
}
