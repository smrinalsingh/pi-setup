import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import { HubConnection } from "../../lib/remote-control/connection.ts";
import { HubWebSocket } from "../../lib/remote-control/hub-websocket.ts";
import { DaemonSocket } from "../../lib/remote-daemon/socket.mjs";
import { FRAME_LIMIT } from "../../lib/remote-daemon/wire.mjs";
import { startHub } from "../remote-daemon/fake-hub.mjs";
import { tlsFixture, tlsSkip } from "./tls-fixture.mjs";

async function* clientControls(socket: Duplex) {
	let buf = Buffer.alloc(0);
	for await (const chunk of socket) {
		buf = Buffer.concat([buf, chunk]);
		while (buf.length >= 2) {
			const op = buf[0] & 15, len = buf[1] & 127;
			assert.ok(op >= 8 && buf[0] === (128 | op) && len <= 125, "a complete control frame");
			assert.ok(buf[1] & 128, "client control frames must use a mask");
			if (buf.length < len + 6) break;
			const payload = buf.subarray(6, len + 6).map((b, i) => b ^ buf[2 + i % 4]);
			buf = buf.subarray(len + 6);
			yield { op, payload };
		}
	}
}

const closePayload = (code: number, reason = "") => {
	const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
	payload.writeUInt16BE(code);
	payload.write(reason, 2);
	return payload;
};

async function wire(t: TestContext) {
	const tls = tlsFixture(t);
	const upgraded = Promise.withResolvers<Duplex>();
	let peer: Duplex | undefined;
	const server = tls.serverFor();
	server.on("upgrade", (req, socket) => {
		peer = socket;
		const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		upgraded.resolve(socket);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => {
		peer?.destroy();
		server.closeAllConnections();
		server.close(() => resolve());
	}));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const ws = new HubWebSocket(`wss://127.0.0.1:${addr.port}/agent`, tls.pin);
	const opened = Promise.withResolvers<void>();
	ws.onopen = () => opened.resolve();
	const socket = await upgraded.promise;
	await opened.promise;
	return {
		ws, socket, controls: clientControls(socket),
		send: (op: number, payload: Buffer) => socket.write(Buffer.concat([Buffer.from([128 | op, payload.length]), payload])),
		closed: () => once(ws, "close", { signal: t.signal }).then(([ev]): CloseEvent => ev),
	};
}

const tlsTest = { skip: tlsSkip, timeout: 5000 };

test("HubWebSocket answers a wire Ping with a masked Pong, even while waiting for the hub's Close reply", tlsTest, async (t) => {
	const { ws, controls, send, closed } = await wire(t);
	const ping = Buffer.from([0, 128, 255, 42]);
	send(9, ping);
	assert.deepEqual((await controls.next()).value, { op: 10, payload: ping });
	ws.close(1000);
	assert.deepEqual((await controls.next()).value, { op: 8, payload: closePayload(1000) });
	assert.equal(ws.readyState, 2, "still closing before the hub's reply");
	send(9, ping);
	assert.deepEqual((await controls.next()).value, { op: 10, payload: ping }, "no early TCP shutdown");
	const reply = closed();
	send(8, closePayload(4001, "hub finished"));
	const ev = await reply;
	assert.equal(ev.code, 4001, "report the received code, not the one sent by the client");
	assert.equal(ev.reason, "hub finished");
	assert.equal((await controls.next()).done, true, "the client finishes TCP without sending a second Close");
});

test("HubWebSocket maps an empty hub Close to 1005 and replies with an empty masked Close", tlsTest, async (t) => {
	const { controls, send, closed } = await wire(t);
	const reply = closed();
	send(8, Buffer.alloc(0));
	assert.equal((await reply).code, 1005);
	assert.deepEqual((await controls.next()).value, { op: 8, payload: Buffer.alloc(0) });
});

test("HubWebSocket reports 1006 when TCP drops without replying to the client's Close", tlsTest, async (t) => {
	const { ws, socket, controls, closed } = await wire(t);
	ws.close(1000);
	assert.deepEqual((await controls.next()).value, { op: 8, payload: closePayload(1000) });
	const reply = closed();
	socket.destroy();
	assert.equal((await reply).code, 1006);
});

test("HubWebSocket bounds the wait for a silent peer's Close reply", tlsTest, async (t) => {
	const { ws, controls, closed } = await wire(t);
	const reply = closed();
	ws.close(1000);
	assert.deepEqual((await controls.next()).value, { op: 8, payload: closePayload(1000) });
	assert.equal((await reply).code, 1006);
});

for (const daemon of [false, true]) {
	test(`${daemon ? "DaemonSocket" : "pinned HubWebSocket"} rejects the first frame over budget under sustained backpressure`,
		{ skip: !daemon && tlsSkip, timeout: 5000 }, async (t) => {
			const tls = daemon ? undefined : tlsFixture(t);
			const token = "fixture";
			const hub = await startHub(0, token, tls?.serverFor);
			t.after(() => hub.stop());
			const path = daemon ? "/daemon" : "/agent";
			const ready = Promise.withResolvers<void>();
			const conn = new HubConnection({
				url: hub.url.replace(/^http/, "ws") + path, hubPin: tls?.pin,
				WebSocketImpl: daemon ? DaemonSocket : undefined,
				auth: () => ({ t: "auth", v: 1, deviceId: "d_local", token }),
				onReady: () => ready.resolve(), onState() {}, onMessage: assert.fail,
			});
			t.after(() => conn.stop());
			conn.start();
			await ready.promise;
			const socket: Duplex = Reflect.get(conn.ws!, "socket");
			// Never drain writes, regardless of the OS/TLS send-buffer size on this host.
			socket.cork();
			const makeFrame = (bytes: number) => ({ text: "x".repeat(bytes - 11) });
			const budget = daemon ? FRAME_LIMIT : 8 * 1024 * 1024;
			const payloadSize = 32 * 1024;
			const encodedSize = payloadSize + 8; // 16-bit length and 4-byte mask.
			const frame = makeFrame(payloadSize);
			let queued = socket.writableLength;
			for (; queued + encodedSize + 126 <= budget; queued += encodedSize) {
				assert.equal(conn.send(frame), true, "backpressured writes within budget are accepted");
				assert.equal(socket.writableLength, queued + encodedSize);
			}
			assert.ok(queued > budget / 2);
			const last = makeFrame(budget - queued);
			assert.equal(Buffer.byteLength(JSON.stringify(last)) + queued, budget, "only the framing pushes it over budget");
			const write = t.mock.method(socket, "write");
			assert.equal(conn.send(last), false, "callers see the rejected send synchronously");
			assert.equal(write.mock.callCount(), 0, "no over-budget bytes were queued");
			assert.equal(conn.ready, false, "the overflowed transport is no longer open");
			assert.equal(conn.send({ t: "ping" }), false);
		});
}
