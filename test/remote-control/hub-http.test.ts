import assert from "node:assert/strict";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { after, before, test } from "node:test";
import { normalizeHubUrl, type HubUrl } from "../../lib/remote-control/config.ts";
import { postJson, requestPairing, requestUnpair } from "../../lib/remote-control/hub-http.ts";
// @ts-ignore test-only ESM helper
import { startFakeHub } from "./fake-hub.mjs";
import { tlsFixture, tlsSkip } from "./tls-fixture.mjs";

type Seen = { path: string; headers: IncomingMessage["headers"]; body: string };
let seen: Seen[] = [];
let reply: (path: string, res: ServerResponse) => void = (_p, res) => res.end("{}");
let server: ReturnType<typeof createServer>;
let base = "";
let endpoint: HubUrl;

before(async () => {
	server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			seen.push({ path: req.url ?? "", headers: req.headers, body });
			reply(req.url ?? "", res);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${(server.address() as any).port}`;
	endpoint = normalizeHubUrl(base);
});
after(() => new Promise<void>((r) => server.close(() => r())));

const respond = (status: number, body: unknown, headers: Record<string, string> = {}) => (_p: string, res: ServerResponse) => {
	res.writeHead(status, { "content-type": "application/json", ...headers });
	res.end(JSON.stringify(body));
};
const pairReq = { code: "K7QF-3MXD", name: "dev", platform: "linux", user: "u", piVersion: "1.7.0" };

test("postJson sends JSON with the JSON content type and no Origin header", async () => {
	seen = [];
	reply = respond(200, { ok: true });
	const r = await postJson(`${base}/pair`, { a: 1 }, 2000);
	assert.deepEqual(r, { status: 200, ok: true, body: { ok: true } });
	assert.equal(seen[0].headers["content-type"], "application/json");
	assert.equal(seen[0].headers.origin, undefined);
	assert.deepEqual(JSON.parse(seen[0].body), { a: 1 });
});

test("a redirecting hub never gets the credentials re-sent elsewhere (redirect: error)", async () => {
	seen = [];
	reply = (p, res) => {
		if (p.startsWith("/elsewhere")) return respond(200, { deviceId: "d_x", token: "stolen" })(p, res);
		res.writeHead(307, { location: `${base}/elsewhere${p}` });
		res.end();
	};
	await assert.rejects(requestPairing(endpoint, pairReq, 2000), /cannot reach the hub/);
	assert.equal(await requestUnpair(endpoint, { deviceId: "d_1", token: "secret" }, 2000), false);
	assert.deepEqual(seen.map((s) => s.path), ["/pair", "/unpair"], "the redirect target was never contacted");
	assert.ok(seen.every(s => s.headers["x-pi-tunnel"] === undefined));
});

test("requestPairing: success, and the hub name has control characters removed", async () => {
	reply = respond(200, { deviceId: "d_0123456789ab", token: "tok", hubName: "Ho\x1b[2Jme\u202e" });
	assert.deepEqual(await requestPairing(endpoint, pairReq, 2000), { deviceId: "d_0123456789ab", token: "tok", hubName: "Ho[2Jme" });
	reply = respond(200, { deviceId: "d_0123456789ab", token: "tok", hubName: "\x1b" });
	assert.deepEqual(await requestPairing(endpoint, pairReq, 2000), { deviceId: "d_0123456789ab", token: "tok" });
});

test("requestPairing sends a ticket as code over direct HTTP without a tunnel proof", async () => {
	seen = [];
	reply = respond(200, { deviceId: "d_0123456789ab", token: "tok" });
	await requestPairing(endpoint, { ...pairReq, code: " k7qf3mxd-r2c5t6v ywz8a b fghjk " }, 2000);
	assert.deepEqual(seen.map(s => s.path), ["/pair"]);
	assert.equal(seen[0].headers["x-pi-tunnel"], undefined);
	assert.deepEqual(JSON.parse(seen[0].body), { ...pairReq, code: "K7QF3-MXDR2-C5T6V-YWZ8A-BFGHJK" });
});

test("requestPairing does not surface a ticket echoed by the hub", async () => {
	const code = "K7QF3-MXDR2-C5T6V-YWZ8A-BFGHJK";
	const creds = { deviceId: "d_0123456789ab", token: "tok" };
	const echoed = code.toLowerCase().replaceAll("-", " ");
	const req = { ...pairReq, code };
	reply = respond(500, { error: `failed to redeem ${echoed}` });
	await assert.rejects(requestPairing(endpoint, req, 2000), { message: "pairing failed (HTTP 500)" });
	reply = respond(200, { ...creds, hubName: `Pi ${echoed}` });
	assert.deepEqual(await requestPairing(endpoint, req, 2000), creds);
	reply = respond(200, { ...creds, deviceId: code });
	await assert.rejects(requestPairing(endpoint, req, 2000), { message: "pairing failed (HTTP 200)" });
});

test("requestPairing errors are fixed texts or cleaned hub strings", async () => {
	reply = respond(403, { error: "invalid_code" });
	await assert.rejects(requestPairing(endpoint, pairReq, 2000), /pairing code is invalid or expired/);
	reply = respond(429, { error: "rate_limited", retryAfter: 42.2 });
	await assert.rejects(requestPairing(endpoint, pairReq, 2000), /retry in 43 s$/);
	reply = respond(429, { retryAfter: "\x1b[2J" });
	await assert.rejects(requestPairing(endpoint, pairReq, 2000), /retry in a few s$/);
	reply = respond(500, { error: "\x1b]0;title\x07boom" });
	await assert.rejects(requestPairing(endpoint, pairReq, 2000), (err: Error) => err.message === "pairing failed (HTTP 500 ]0;titleboom)");
	reply = respond(200, { deviceId: 5 });
	await assert.rejects(requestPairing(endpoint, pairReq, 2000), /pairing failed \(HTTP 200\)/);
	await assert.rejects(requestPairing(normalizeHubUrl("http://127.0.0.1:1"), pairReq, 2000), /cannot reach the hub at http:\/\/127\.0\.0\.1:1/);
});

test("requestUnpair: true only when the hub confirms", async () => {
	reply = respond(200, { ok: true });
	assert.equal(await requestUnpair(endpoint, { deviceId: "d", token: "t" }, 2000), true);
	reply = respond(403, { error: "unauthorized" });
	assert.equal(await requestUnpair(endpoint, { deviceId: "d", token: "t" }, 2000), false);
	assert.equal(await requestUnpair(normalizeHubUrl("http://127.0.0.1:1"), { deviceId: "d", token: "t" }, 2000), false);
});

for (const pinned of [false, true]) {
	test(`${pinned ? "pinned HTTPS" : "plain HTTP"}: pair caps streamed bytes and unpair does not wait for a body`,
		{ skip: pinned && tlsSkip, timeout: 5000 }, async (t) => {
			const tls = pinned ? tlsFixture(t) : undefined;
			const create = tls?.serverFor ?? createServer;
			const pairClosed = Promise.withResolvers<void>();
			const unpairClosed = Promise.withResolvers<void>();
			const limit = 64 * 1024;
			const creds = { deviceId: "d_fixture", token: "fixture" };
			const full = JSON.stringify(creds).padEnd(limit);
			let overflow = false;
			const listener = create((req: IncomingMessage, res: ServerResponse) => {
				req.resume();
				res.writeHead(200, { "content-type": "application/json" });
				if (req.url === "/unpair") {
					res.once("close", unpairClosed.resolve);
					res.flushHeaders(); // Deliberately never send or finish the body.
					return;
				}
				res.write(full.slice(0, limit / 2)); // No Content-Length.
				if (!overflow) return res.end(full.slice(limit / 2));
				res.once("close", pairClosed.resolve);
				res.write(full.slice(limit / 2) + " ");
			});
			await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
			t.after(() => new Promise<void>((resolve) => {
				listener.closeAllConnections();
				listener.close(() => resolve());
			}));
			const addr = listener.address();
			assert.ok(addr && typeof addr !== "string");
			const target = normalizeHubUrl(`${pinned ? "https" : "http"}://127.0.0.1:${addr.port}${tls ? `#${tls.pin}` : ""}`);
			assert.deepEqual(await requestPairing(target, pairReq), creds, "allow a body of exactly 64 KiB");
			overflow = true;
			await assert.rejects(requestPairing(target, pairReq), /hub response exceeds 64 KiB/);
			await pairClosed.promise;
			assert.equal(await requestUnpair(target, creds, 10_000), true, "headers alone confirm revocation");
			await unpairClosed.promise;
		});
}

test("the fake hub applies the agent-listener rules: Origin → 403, non-JSON POST → 415, headers recorded", async () => {
	const hub = await startFakeHub({ codes: [] });
	try {
		const raw = (method: string, path: string, headers: Record<string, string>, body = "") =>
			new Promise<number>((resolve, reject) => {
				const req = request(`${hub.url}${path}`, { method, headers }, (res) => {
					res.resume();
					resolve(res.statusCode ?? 0);
				});
				req.on("error", reject);
				req.end(body);
			});
		assert.equal(await raw("GET", "/health", {}), 200);
		assert.equal(await raw("GET", "/health", { origin: "http://evil" }), 403);
		assert.equal(await raw("POST", "/pair", { "content-type": "text/plain" }, "{}"), 415);
		assert.equal(await raw("POST", "/pair", {}, "{}"), 415);
		assert.equal(await raw("POST", "/pair", { "content-type": "application/json", origin: "http://evil" }, "{}"), 403);
		assert.equal(await raw("POST", "/pair", { "content-type": "application/json; charset=utf-8" }, '{"code":"x"}'), 403, "invalid_code");
		assert.equal(hub.requests.length, 6);
		assert.equal(hub.requests[1].headers.origin, "http://evil");
		const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/agent`);
		await new Promise((r) => ws.addEventListener("open", r));
		ws.close();
		const upgrade = hub.requests.find((r: any) => r.kind === "upgrade");
		assert.equal(upgrade.headers.origin, undefined, "Node's WebSocket sends no Origin header");
	} finally {
		await hub.stop();
	}
});
