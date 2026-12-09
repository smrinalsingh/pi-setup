// Loopback-only test bridge. The HTTP side verifies the entry proof and records upgrades and framing;
// only the backend TLS listener can read the pairing and auth traffic.
import assert from "node:assert/strict";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";

// Check the two §26.4 forms independently of the client's proof generator.
export function verifyTunnelProof(proof, { devices, tickets = [] }, now = Math.floor(Date.now() / 1000)) {
	if (typeof proof !== "string") return false;
	const parts = /^(?:d1\.([^.]+)|p1)\.(0|[1-9][0-9]*)\.([A-Za-z0-9_-]{43})$/.exec(proof);
	if (!parts || Math.abs(now - Number(parts[2])) > 120) return false;
	const [, deviceId, timestamp, mac] = parts;
	const received = Buffer.from(mac, "ascii");
	const matches = (secret, message) => {
		const key = Buffer.from(createHash("sha256").update(secret).digest("hex"), "ascii");
		const expected = createHmac("sha256", key).update(message).digest("base64url");
		return timingSafeEqual(received, Buffer.from(expected, "ascii"));
	};
	if (deviceId !== undefined) {
		const token = devices?.get(deviceId)?.token;
		return typeof token === "string" && matches(token, `pi-tunnel/v1|d|${deviceId}|${timestamp}`);
	}
	let admitted = false;
	for (const ticket of tickets) {
		const symbols = ticket.toUpperCase().replace(/[\s-]/g, "");
		if (!/^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{26}$/.test(symbols)) continue;
		const grouped = symbols.replace(/^(.{5})(.{5})(.{5})(.{5})(.{6})$/, "$1-$2-$3-$4-$5");
		if (matches(grouped, `pi-tunnel/v1|p|${timestamp}`)) admitted = true;
	}
	return admitted;
}

function frame(op, data, final) {
	const len = data.length;
	const header = Buffer.alloc(len < 126 ? 2 : len < 65536 ? 4 : 10);
	header[0] = (final ? 128 : 0) | op;
	header[1] = len < 126 ? len : len < 65536 ? 126 : 127;
	if (header.length === 4) header.writeUInt16BE(len, 2);
	if (header.length === 10) header.writeBigUInt64BE(BigInt(len), 2);
	return Buffer.concat([header, data]);
}

export async function startFakeTunnel(t, { port, path = "/tunnel", devices, tickets, status, serverFor = createServer, head, stallUpgrade = false } = {}) {
	const sockets = new Set();
	const pendingUpgrades = new Set();
	const peers = [];
	const requests = [];
	const record = req => requests.push({ url: req.url, method: req.method, headers: req.headers });
	const server = serverFor((req, res) => {
		record(req);
		res.writeHead(status ?? 404).end("proxy error page, not part of the hub protocol");
	});
	function track(socket) {
		sockets.add(socket);
		socket.on("error", () => socket.destroy());
		socket.once("close", () => sockets.delete(socket));
	}
	server.on("connection", track);
	server.on("upgrade", (req, socket) => {
		track(socket);
		record(req);
		if (req.method !== "GET" || req.url !== path) return socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
		const proofs = req.headersDistinct["x-pi-tunnel"];
		if (proofs?.length !== 1 || !verifyTunnelProof(proofs[0], { devices, tickets })) {
			return socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
		}
		if (status) return socket.end(`HTTP/1.1 ${status} Proxy Error\r\nContent-Length: 0\r\n\r\n`);
		socket.once("end", () => socket.destroy());
		if (stallUpgrade) {
			pendingUpgrades.add(socket);
			socket.once("close", () => pendingUpgrades.delete(socket));
			socket.resume();
			return;
		}
		const key = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
		const upgrade = Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
		socket.write(head ? Buffer.concat([upgrade, frame(...head, true)]) : upgrade);
		const backend = port ? connect(port, "127.0.0.1") : undefined;
		if (backend) track(backend);
		let sentClose = false;
		const peer = {
			socket, backend, frames: [], closed: false,
			send(op, data = Buffer.alloc(0), final = true) {
				if (op === 8) sentClose = true;
				if (socket.writable) return socket.write(frame(op, data, final));
			},
		};
		peers.push(peer);
		backend?.on("data", data => { if (peer.send(2, data) === false) backend.pause(); });
		socket.on("drain", () => backend?.resume());
		backend?.once("end", () => { peer.send(8); socket.resume(); });
		socket.once("close", () => { peer.closed = true; backend?.destroy(); });
		backend?.on("drain", () => socket.resume());
		let buf = Buffer.alloc(0);
		socket.on("data", chunk => {
			buf = Buffer.concat([buf, chunk]);
			while (buf.length >= 2) {
				const op = buf[0] & 15, tag = buf[1] & 127;
				const off = tag === 127 ? 10 : tag === 126 ? 4 : 2;
				if (buf.length < off + 4) return;
				assert.ok(buf[1] & 128, "outer client frames must be masked");
				const len = tag === 127 ? Number(buf.readBigUInt64BE(2)) : tag === 126 ? buf.readUInt16BE(2) : tag;
				assert.ok(len <= 64 * 1024, "outer client messages must be at most 64 KiB");
				if (buf.length < off + 4 + len) return;
				const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
				for (let i = 0; i < len; i++) data[i] ^= buf[off + i % 4];
				buf = buf.subarray(off + 4 + len);
				peer.frames.push({ op, data });
				if (op === 2) {
					if (!sentClose && backend?.writable && !backend.write(data)) socket.pause();
				} else if (op === 8) {
					if (!sentClose) peer.send(8, data);
					socket.end();
					return;
				} else assert.ok(op === 9 || op === 10, "the wire carries binary data or control frames only");
			}
		});
	});
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise(resolve => {
		for (const socket of sockets) socket.destroy();
		server.close(resolve);
	}));
	return { url: `${serverFor === createServer ? "ws" : "wss"}://127.0.0.1:${server.address().port}`, requests, peers, pendingUpgrades };
}
