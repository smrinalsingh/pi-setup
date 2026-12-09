import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { normalizeHubUrl, type HubUrl } from "../../lib/remote-control/config.ts";
import { HubConnection } from "../../lib/remote-control/connection.ts";
import { requestPairing, requestUnpair } from "../../lib/remote-control/hub-http.ts";
import { pinnedHubRequest } from "../../lib/remote-control/hub-tls.ts";
import { HubTunnelError, openHubTunnel, tunnelProof } from "../../lib/remote-control/hub-tunnel.ts";
import { startFakeHub } from "./fake-hub.mjs";
import { startFakeTunnel, verifyTunnelProof } from "./fake-tunnel.mjs";
import { tlsFixture, tlsSkip } from "./tls-fixture.mjs";

const pairReq = { code: "K7QF3-MXDR2-C5T6V-YWZ8A-BFGHJK", name: "fixture", platform: "linux", user: "fixture", piVersion: "1.8.0" };
const pin = `sha256/${"A".repeat(43)}`;
const device = { deviceId: "d_0123456789ab", token: "tunnel-test-token" };
const devices = new Map([[device.deviceId, device]]);
const tickets = [pairReq.code];
const ts = 1_700_000_000;

async function until<T>(check: () => T | undefined | false): Promise<T> {
	for (let i = 0; i < 200; i++) {
		const value = check();
		if (value) return value;
		await sleep(10);
	}
	return assert.fail("timed out waiting for the tunnel");
}

function agent(endpoint: HubUrl, auth: () => object, credentials = device, delay: ((attempt: number) => number) | null = () => 10_000) {
	return new HubConnection({
		url: endpoint.ws, hubPin: endpoint.hubPin, tunnel: { url: endpoint.tunnelUrl!, credentials }, auth,
		onReady() {}, onMessage() {}, onState() {}, delay: delay ?? undefined,
	});
}

test("hub tunnel: §26.4 device proof matches a known-answer vector and the verifier's timestamp window", () => {
	const expected = "d1.d_0123456789ab.1700000000.F3T1kqCZV0kzzeR6ftn1S5Nwep852cbfgEc8uaNrsC8";
	assert.equal(tunnelProof(device, ts), expected);
	for (const offset of [-120, 0, 120]) assert.ok(verifyTunnelProof(expected, { devices }, ts + offset));
	for (const offset of [-121, 121]) assert.ok(!verifyTunnelProof(expected, { devices }, ts + offset));
});

test("hub tunnel: §26.4 pairing proof matches a known-answer vector keyed by the normalized ticket", () => {
	const expected = "p1.1700000000.KRF-4bctJwAJsXJuHu0FGe6vL-EjAgymh7rQsNfgSMQ";
	assert.equal(tunnelProof({ ticket: " k7qf3mxd-r2c5t6v ywz8a b fghjk " }, ts), expected);
	assert.throws(() => tunnelProof({ ticket: "K7QF-3MXD" }, ts), { message: "invalid pairing ticket" });
	assert.ok(verifyTunnelProof(expected, { tickets }, ts));
	assert.ok(!verifyTunnelProof(expected, { tickets: ["K7QF3-MXDR2-C5T6V-YWZ8A-BFGHJM"] }, ts));
});

test("hub tunnel: a short code is refused locally before the outer connection", async t => {
	const tunnel = await startFakeTunnel(t);
	const endpoint = normalizeHubUrl(`${tunnel.url}#${pin}`);
	await assert.rejects(requestPairing(endpoint, { ...pairReq, code: " k7qf 3m-xd " }), {
		message: "From anywhere pairing needs the long code from the From anywhere command",
	});
	assert.deepEqual(tunnel.requests, []);
});

test("hub tunnel: pair by ticket, agent upgrade and unpair use separate inner TLS connections and the outer prefix only", { skip: tlsSkip }, async t => {
	const tls = tlsFixture(t);
	const hub = await startFakeHub({ codes: tickets, serverFor: tls.serverFor });
	t.after(() => hub.stop());
	const tunnel = await startFakeTunnel(t, { port: hub.port, devices: hub.devices, tickets: hub.codes, path: "/public/pi/tunnel" });
	const endpoint = normalizeHubUrl(`${tunnel.url}/public/pi#${tls.pin}`);
	const creds = await requestPairing(endpoint, { ...pairReq, code: pairReq.code.toLowerCase().replaceAll("-", " ") });
	assert.deepEqual(hub.http[0], { path: "/pair", body: pairReq });
	const conn = agent(endpoint, () => ({ t: "auth", v: 1, ...creds, session: { id: "tunnel-session" }, state: {} }), creds);
	try {
		conn.start();
		assert.equal((await hub.waitFor((f: any) => f.t === "auth")).token, creds.token);
		await until(() => conn.ready);
		assert.ok(conn.send({ t: "ping" }));
		await hub.waitFor((f: any) => f.t === "ping");
		await conn.stop("off");
		assert.ok(await requestUnpair(endpoint, creds));
		assert.deepEqual(hub.requests.map((r: any) => r.path), ["/pair", "/agent", "/unpair"]);
		assert.deepEqual(tunnel.requests.map(r => [r.method, r.url]), Array(3).fill(["GET", "/public/pi/tunnel"]));
		assert.deepEqual(tunnel.requests.map(r => r.headers["x-pi-tunnel"].split(".")[0]), ["p1", "d1", "d1"]);
		assert.ok(tunnel.requests.every(r => !r.headers.origin && !r.headers.authorization && !r.headers["sec-websocket-protocol"]));
		assert.ok(hub.requests.every(r => r.headers["x-pi-tunnel"] === undefined), "the proof is outer-only");
		assert.equal(tls.connections.length, 3);
		assert.ok(tls.connections.every(p => p.version === "TLSv1.3" && p.bytes > 0));
		await until(() => tunnel.peers.every(p => p.closed));
	} finally { await conn.stop(); }
});

test("hub tunnel: an inner pin mismatch is reported unchanged and sends zero decrypted request bytes", { skip: tlsSkip }, async t => {
	const tls = tlsFixture(t, "TLSv1.2");
	const hub = await startFakeHub({ codes: [pairReq.code], serverFor: tls.serverFor });
	t.after(() => hub.stop());
	const tunnel = await startFakeTunnel(t, { port: hub.port, tickets, devices });
	const endpoint = normalizeHubUrl(`${tunnel.url}#${tls.wrongPin}`);
	await assert.rejects(requestPairing(endpoint, pairReq), { message: tls.mismatch });
	assert.equal((await tls.closedConnection(0)).bytes, 0);
	const conn = agent(endpoint, () => assert.fail("cannot authenticate without a verified pin"));
	try {
		conn.start();
		await until(() => conn.state === "retrying");
		assert.equal(conn.lastError, tls.mismatch);
		assert.equal((await tls.closedConnection(1)).bytes, 0);
		assert.deepEqual(hub.requests, []);
	} finally { await conn.stop(); }
});

test("hub tunnel: outer HTTP 502 is distinguished from a hub response for pairing, unpairing, and the agent", async t => {
	const tunnel = await startFakeTunnel(t, { status: 502, tickets, devices });
	const endpoint = normalizeHubUrl(`${tunnel.url}#${pin}`);
	const message = `could not reach the hub tunnel: HTTP 502 on WebSocket upgrade (${endpoint.tunnelUrl})`;
	await assert.rejects(requestPairing(endpoint, pairReq), { message });
	await assert.rejects(requestUnpair(endpoint, device), { message });
	const conn = agent(endpoint, () => assert.fail("cannot authenticate on a rejected upgrade"));
	try {
		conn.start();
		await until(() => conn.state === "retrying");
		assert.equal(conn.lastError, message);
		assert.equal(tunnel.peers.length, 0);
	} finally { await conn.stop(); }
});

test("hub tunnel: outer HTTP 403 keeps the tunnel diagnostic for valid credentials; reconnect waits and signs again", async t => {
	const tunnel = await startFakeTunnel(t, { tickets, devices, status: 403 }); // Valid proofs can get a proxy refusal.
	const endpoint = normalizeHubUrl(`${tunnel.url}#${pin}`);
	const message = `could not reach the hub tunnel: HTTP 403 on WebSocket upgrade; the hub tunnel refused the connection (credential refused, too many attempts, or proxy policy) (${endpoint.tunnelUrl})`;
	await assert.rejects(requestPairing(endpoint, pairReq), { message });
	await assert.rejects(requestUnpair(endpoint, device), { message });
	assert.equal(tunnel.requests.length, 2, "pair and unpair are one-shot requests");

	const conn = agent(endpoint, () => assert.fail("cannot authenticate on a refused upgrade"), device, null);
	t.mock.method(Math, "random", () => 0.5); // Keep the default backoff but make its jitter deterministic.
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: ts * 1000 });
	try {
		conn.start();
		await until(() => conn.attempt === 1);
		assert.equal(conn.state, "retrying");
		assert.equal(conn.lastError, message);
		assert.equal(tunnel.requests.length, 3);
		t.mock.timers.tick(999);
		assert.equal(conn.gen, 1);
		t.mock.timers.tick(1);
		await until(() => conn.attempt === 2);
		assert.equal(conn.lastError, message);
		assert.equal(tunnel.requests.length, 4);
		assert.equal(tunnel.peers.length, 0);
		assert.deepEqual(tunnel.requests.slice(2).map(r => r.headers["x-pi-tunnel"]), [tunnelProof(device, ts), tunnelProof(device, ts + 1)]);
	} finally { await conn.stop(); }
});

test("hub tunnel: wss rejects a self-signed outer certificate even with NODE_TLS_REJECT_UNAUTHORIZED=0 and a matching pin", { skip: tlsSkip }, async t => {
	const tls = tlsFixture(t);
	const tunnel = await startFakeTunnel(t, { tickets, serverFor: tls.serverFor });
	const endpoint = normalizeHubUrl(`${tunnel.url}#${tls.pin}`);
	const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
	try {
		await assert.rejects(requestPairing(endpoint, pairReq), (err: Error) => {
			assert.ok(err instanceof HubTunnelError);
			assert.match(err.message, /^could not reach the hub tunnel: self-signed certificate\b/);
			assert.ok(err.message.endsWith(`(${endpoint.tunnelUrl})`));
			return true;
		});
		assert.deepEqual(tunnel.requests, []);
		assert.deepEqual(tunnel.peers, []);
	} finally {
		if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
	}
});

for (const stallUpgrade of [true, false]) test(`hub tunnel: pairing and agent deadlines distinguish a stalled ${stallUpgrade ? "outer upgrade" : "inner TLS handshake"}`, async t => {
	const path = "/public/tunnel";
	const tunnel = await startFakeTunnel(t, { path, stallUpgrade, tickets, devices });
	const endpoint = normalizeHubUrl(`${tunnel.url}/public#${pin}`);
	const message = `could not reach the hub tunnel: WebSocket upgrade timed out (${endpoint.tunnelUrl})`;
	await assert.rejects(requestPairing(endpoint, pairReq, 400), stallUpgrade ? { message } : (err: Error) => {
		assert.ok(!(err instanceof HubTunnelError));
		assert.ok(err.message.startsWith(`cannot reach the hub at ${endpoint.base}:`));
		return true;
	});
	assert.deepEqual(tunnel.requests.map(r => r.url), [path]);
	if (stallUpgrade) await until(() => tunnel.pendingUpgrades.size === 0);
	else await until(() => tunnel.peers[0]?.closed);

	const conn = agent(endpoint, () => assert.fail("cannot authenticate on a stalled handshake"));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		conn.start();
		if (stallUpgrade) await until(() => tunnel.pendingUpgrades.size === 1);
		else await until(() => tunnel.peers[1]?.frames.some(f => f.op === 2));
		t.mock.timers.tick(10_000);
		assert.equal(conn.state, "retrying");
		assert.equal(conn.tunnelError?.message, stallUpgrade ? message : undefined);
		assert.equal(conn.lastError, stallUpgrade ? message : `could not connect to ${endpoint.ws}`);
		if (stallUpgrade) await until(() => tunnel.pendingUpgrades.size === 0);
		else await until(() => tunnel.peers[1]?.closed);
	} finally { await conn.stop(); }
});

test("hub tunnel: cancelling a pending outer upgrade closes it without a tunnel failure", async t => {
	const tunnel = await startFakeTunnel(t, { stallUpgrade: true, devices });
	const endpoint = normalizeHubUrl(`${tunnel.url}#${pin}`);
	const controller = new AbortController();
	const cancelled = assert.rejects(openHubTunnel({ url: endpoint.tunnelUrl!, credentials: device }, controller.signal), { name: "AbortError" });
	await until(() => tunnel.pendingUpgrades.size === 1);
	controller.abort();
	await cancelled;
	await until(() => tunnel.pendingUpgrades.size === 0);

	const conn = agent(endpoint, () => assert.fail("cannot authenticate on a stalled handshake"));
	try {
		conn.start();
		await until(() => tunnel.pendingUpgrades.size === 1);
	} finally { await conn.stop(); }
	await until(() => tunnel.pendingUpgrades.size === 0);
	assert.equal(conn.state, "detached");
	assert.equal(conn.tunnelError, undefined);
	assert.equal(conn.lastError, undefined);
});

test("hub tunnel: an outer Close tears down inner TLS, replies masked and hides the echoed proof", { skip: tlsSkip }, async t => {
	const tls = tlsFixture(t);
	const hub = await startFakeHub({ codes: [pairReq.code], serverFor: tls.serverFor });
	t.after(() => hub.stop());
	const tunnel = await startFakeTunnel(t, { port: hub.port, devices: hub.devices, tickets: hub.codes });
	const endpoint = normalizeHubUrl(`${tunnel.url}#${tls.pin}`);
	const creds = await requestPairing(endpoint, pairReq);
	const conn = agent(endpoint, () => ({ t: "auth", v: 1, ...creds, session: { id: "closed-outer" }, state: {} }), creds);
	try {
		conn.start();
		await until(() => conn.ready);
		const peer = tunnel.peers[1];
		const proof = tunnel.requests[1].headers["x-pi-tunnel"];
		const close = Buffer.concat([Buffer.from([0x03, 0xf4]), Buffer.from(proof)]); // 1012 Service Restart
		peer.send(8, close);
		await until(() => conn.state === "retrying");
		assert.equal(conn.lastError, "could not reach the hub tunnel: WebSocket closed (1012)");
		assert.equal(conn.stopped, false);
		assert.deepEqual(await until(() => peer.frames.find(f => f.op === 8)), { op: 8, data: close });
		assert.ok((await tls.closedConnection(1)).bytes > 0);
	} finally { await conn.stop(); }
});

test("hub tunnel: outer closure during a partial pairing response is still reported as a tunnel failure", { skip: tlsSkip }, async t => {
	const tls = tlsFixture(t);
	const backend = tls.serverFor((req: IncomingMessage, res: ServerResponse) => {
		assert.equal(req.url, "/pair");
		const peer = tunnel.peers[0];
		// The bridge forwards the partial response before we send the outer Close frame.
		peer.backend!.once("data", () => peer.send(8));
		res.writeHead(200, { "content-type": "application/json", "content-length": 100 });
		res.write('{"deviceId":');
	});
	await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>(resolve => {
		backend.close(() => resolve());
		backend.closeAllConnections();
	}));
	const address = backend.address();
	assert.ok(address && typeof address !== "string");
	const tunnel = await startFakeTunnel(t, { port: address.port, tickets });
	const endpoint = normalizeHubUrl(`${tunnel.url}#${tls.pin}`);
	await assert.rejects(requestPairing(endpoint, pairReq), { message: "could not reach the hub tunnel: WebSocket closed" });
});

test("hub tunnel: aborting an in-flight inner TLS handshake tears down the outer connection", async t => {
	const tunnel = await startFakeTunnel(t, { devices }); // Upgrade successfully but never answer the TLS ClientHello.
	const endpoint = normalizeHubUrl(`${tunnel.url}#${pin}`);
	const target = new URL(endpoint.ws);
	target.protocol = "https:";
	const controller = new AbortController();
	const req = pinnedHubRequest(target, pin, { signal: controller.signal }, { url: endpoint.tunnelUrl!, credentials: device });
	const failed = once(req, "error");
	req.end();
	await until(() => tunnel.peers[0]?.frames.some(f => f.op === 2));
	controller.abort();
	assert.equal((await failed)[0].name, "AbortError");
	await until(() => tunnel.peers[0].closed);
});

test("hub tunnel: outer Ping cadence is 30 s; any inbound frame resets the 75 s hard deadline", async t => {
	const tunnel = await startFakeTunnel(t, { devices });
	const timers = t.mock.timers;
	timers.enable({ apis: ["setInterval", "setTimeout"] });
	const stream = await openHubTunnel({ url: `${tunnel.url}/tunnel`, credentials: device });
	try {
		const peer = tunnel.peers[0];
		const pings = () => peer.frames.filter(f => f.op === 9).length;
		stream.resume();
		timers.tick(29_999);
		assert.equal(pings(), 0);
		timers.tick(1);
		await until(() => pings() === 1);
		timers.tick(30_000);
		await until(() => pings() === 2);
		const data = Buffer.from("keepalive");
		peer.send(9, data);
		assert.deepEqual(await until(() => peer.frames.find(f => f.op === 10)), { op: 10, data });
		timers.tick(30_000);
		await until(() => pings() === 3);
		timers.tick(30_000);
		await until(() => pings() === 4);
		timers.tick(14_999);
		assert.ok(!stream.destroyed);
		const failed = once(stream, "error");
		timers.tick(1);
		const [err] = await failed;
		assert.equal(err.message, "could not reach the hub tunnel: no frames received for 75 s");
		await until(() => peer.closed);
	} finally { stream.destroy(); timers.reset(); }
});

test("hub tunnel: binary frames in the upgrade head and fragments arrive intact; writes split at 64 KiB", async t => {
	const tunnel = await startFakeTunnel(t, { devices, head: [2, Buffer.from("head")] });
	const stream = await openHubTunnel({ url: `${tunnel.url}/tunnel`, credentials: device });
	try {
		const peer = tunnel.peers[0];
		assert.deepEqual((await once(stream, "data"))[0], Buffer.from("head"));
		const fragmented = once(stream, "data");
		peer.send(2, Buffer.from("frag"), false);
		peer.send(0, Buffer.from("ments"));
		assert.deepEqual((await fragmented)[0], Buffer.from("fragments"));
		const size = 64 * 1024;
		const data = Buffer.concat([Buffer.alloc(size, 23), Buffer.alloc(size, 41), Buffer.from("tail")]);
		await new Promise<void>((resolve, reject) => stream.write(data, err => err ? reject(err) : resolve()));
		await until(() => peer.frames.length === 3);
		assert.deepEqual(peer.frames.map(f => [f.op, f.data.length]), [[2, size], [2, size], [2, 4]]);
		assert.deepEqual(Buffer.concat(peer.frames.map(f => f.data)), data);
		stream.destroy();
		await until(() => peer.closed);
	} finally { stream.destroy(); }
});

for (const kind of ["text", "oversized frame", "oversized fragmented message"]) test(`hub tunnel: rejects ${kind}`, async t => {
	const tunnel = await startFakeTunnel(t, { devices });
	const stream = await openHubTunnel({ url: `${tunnel.url}/tunnel`, credentials: device });
	const peer = tunnel.peers[0];
	const failed = once(stream, "error");
	stream.resume();
	if (kind === "text") peer.send(1, Buffer.from("not TLS"));
	else if (kind === "oversized frame") peer.send(2, Buffer.alloc(1024 * 1024 + 1));
	else {
		peer.send(2, Buffer.alloc(1024 * 1024), false);
		peer.send(0, Buffer.from("x"));
	}
	assert.match((await failed)[0].message, /^could not reach the hub tunnel: invalid or oversized data frame$/);
	await until(() => peer.closed);
});
