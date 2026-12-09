import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { get as getHttps } from "node:https";
import { createServer, type Socket } from "node:net";
import { test } from "node:test";
import { normalizeHubUrl } from "../../lib/remote-control/config.ts";
import { HubConnection } from "../../lib/remote-control/connection.ts";
import { postJson, requestPairing, requestUnpair } from "../../lib/remote-control/hub-http.ts";
import { startFakeHub } from "./fake-hub.mjs";
import { tlsFixture, tlsSkip } from "./tls-fixture.mjs";

const pairReq = { code: "K7QF-3MXD", name: "fixture", platform: "linux", user: "fixture", piVersion: "1.8.0" };

test("a pinned TLS hub accepts pairing, agent WebSocket auth and unpairing; ordinary HTTPS still rejects its cert", { skip: tlsSkip }, async (t) => {
	const tls = tlsFixture(t);
	const hub = await startFakeHub({ codes: [pairReq.code], serverFor: tls.serverFor });
	t.after(() => hub.stop());
	const endpoint = normalizeHubUrl(`${hub.url}#${tls.pin}`);
	const { deviceId, token } = await requestPairing(endpoint, pairReq);
	assert.equal(hub.devices.get(deviceId).token, token);
	const conn = new HubConnection({
		url: endpoint.ws, hubPin: endpoint.hubPin,
		auth: () => ({ t: "auth", v: 1, deviceId, token, session: { id: "tls-session" }, state: {} }),
		onReady: () => conn.send({ t: "ping" }), onMessage() {}, onState() {},
	});
	try {
		conn.start();
		assert.equal((await hub.waitFor((f: any) => f.t === "auth")).token, token);
		await hub.waitFor((f: any) => f.t === "ping");
		assert.ok(conn.ready);
		await conn.stop("off");
		assert.ok(await requestUnpair(endpoint, { deviceId, token }));
		assert.deepEqual(hub.requests.map((r: any) => r.path), ["/pair", "/agent", "/unpair"]);
		assert.ok(hub.requests.every((r: any) => r.headers.origin === undefined && r.headers["x-pi-tunnel"] === undefined));
		assert.equal(tls.connections.length, 3, "each request uses a separate TLS connection");
		assert.ok(tls.connections.every((p) => p.version === "TLSv1.3" && p.bytes > 0));
		await assert.rejects(fetch(`${hub.url}/health`), (err: Error) => (err.cause as NodeJS.ErrnoException)?.code === "DEPTH_ZERO_SELF_SIGNED_CERT");
		await assert.rejects(new Promise((_resolve, reject) => getHttps(`${hub.url}/health`).on("error", reject)), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
	} finally { await conn.stop(); }
});

test("a wrong pin sends zero decrypted bytes for pair, unpair and each agent WebSocket attempt", { skip: tlsSkip }, async (t) => {
	// TLS 1.2 lets the server record handshake completion before the client can reject the key.
	const tls = tlsFixture(t, "TLSv1.2");
	const hub = await startFakeHub({ codes: [pairReq.code], serverFor: tls.serverFor });
	t.after(() => hub.stop());
	const endpoint = normalizeHubUrl(`${hub.url}#${tls.wrongPin}`);
	await assert.rejects(requestPairing(endpoint, pairReq), { message: tls.mismatch });
	assert.equal((await tls.closedConnection(0)).bytes, 0, "no POST /pair bytes");
	await assert.rejects(requestUnpair(endpoint, { deviceId: "d_fixture", token: "fixture" }), { message: tls.mismatch });
	assert.equal((await tls.closedConnection(1)).bytes, 0, "no POST /unpair bytes");

	const attempts: number[] = [];
	let authCalls = 0;
	const conn = new HubConnection({
		url: endpoint.ws, hubPin: endpoint.hubPin,
		auth: () => { authCalls++; return {}; },
		onReady: assert.fail, onMessage: assert.fail, onState() {},
		delay: (attempt) => { attempts.push(attempt); return attempt === 0 ? 10 : 10_000; },
	});
	try {
		conn.start();
		assert.equal((await tls.closedConnection(2)).bytes, 0, "no GET /agent bytes");
		assert.equal((await tls.closedConnection(3)).bytes, 0, "no GET /agent bytes on retry");
		assert.equal(authCalls, 0);
		assert.deepEqual(attempts, [0, 1], "pin mismatch follows the unreachable-hub backoff");
		assert.equal(conn.state, "retrying");
		assert.equal(conn.lastError, tls.mismatch);
		assert.deepEqual(hub.requests, []);
	} finally { await conn.stop(); }
	await requestPairing(normalizeHubUrl(`${hub.url}#${tls.pin}`), pairReq);
	assert.ok((await tls.closedConnection(4)).bytes > 0, "measurement also sees request bytes on the same TLS 1.2 server");
});

test("HTTPS refuses a missing pin and never resends pairing data to a redirect target", { skip: tlsSkip }, async (t) => {
	const tls = tlsFixture(t);
	const paths: Array<string | undefined> = [];
	const server = tls.serverFor((req: IncomingMessage, res: ServerResponse) => {
		paths.push(req.url);
		res.writeHead(307, { Location: "/elsewhere" });
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const url = `https://127.0.0.1:${addr.port}/pair`;
	await assert.rejects(postJson(url, pairReq, 2000), /requires a valid pinned hub key/);
	assert.deepEqual(tls.connections, []);
	await assert.rejects(postJson(url, pairReq, 2000, tls.pin), /hub redirected the request/);
	assert.deepEqual(paths, ["/pair"]);
});

test("timing out a pinned request tears down a stalled TLS handshake", { timeout: 5000 }, async (t) => {
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.resume(); // Read bytes so the test sees EOF; never speak TLS.
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => {
		for (const socket of sockets) socket.destroy();
		server.close(() => resolve());
	}));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const endpoint = normalizeHubUrl(`https://127.0.0.1:${addr.port}#sha256/${"A".repeat(43)}`);
	const accepted = once(server, "connection", { signal: t.signal });
	const timedOut = assert.rejects(requestPairing(endpoint, pairReq, 100), /operation was aborted/i);
	const [socket] = await accepted;
	const closed = once(socket, "close", { signal: t.signal });
	await timedOut;
	await closed;
	assert.ok(socket.destroyed, "the accepted socket was torn down before the HTTP handoff");
});
