import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKOFF_S, backoffDelay, HubConnection, type HubConnectionOptions } from "../../lib/remote-control/connection.ts";
import type { ConnState } from "../../lib/remote-control/status.ts";
// @ts-ignore test-only ESM helper
import { startFakeHub } from "./fake-hub.mjs";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Polls client-side conditions (hub.until only re-checks on hub events). */
async function until<T>(check: () => T, ms: number, label: string): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = check();
		if (v) return v;
		if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
		await sleep(10);
	}
}

test("backoff schedule 1, 2, 5, 10, 30 s with ±20 % jitter, capped at 30 s", () => {
	assert.deepEqual(BACKOFF_S, [1, 2, 5, 10, 30]);
	assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map((a) => backoffDelay(a, () => 0.5)), [1000, 2000, 5000, 10000, 30000, 30000, 30000]);
	assert.equal(backoffDelay(0, () => 0), 800);
	assert.equal(backoffDelay(0, () => 1), 1200);
	assert.equal(backoffDelay(4, () => 0), 24000);
	assert.equal(backoffDelay(4, () => 1), 36000);
	assert.equal(backoffDelay(-3, () => 0.5), 1000);
	for (let i = 0; i < 200; i++) {
		const d = backoffDelay(2);
		assert.ok(d >= 4000 && d <= 6000, String(d));
	}
});

let hub: any;
let device: { id: string; token: string };

before(async () => {
	hub = await startFakeHub({ codes: [] });
	device = { id: "d_000000000001", token: "tok-1" };
	hub.devices.set(device.id, { token: device.token, name: "t" });
});
after(() => hub.stop());

function connect(over: Partial<HubConnectionOptions> & { sessionId?: string; token?: string } = {}) {
	const states: [ConnState, number | undefined][] = [];
	const ready: any[] = [];
	const messages: any[] = [];
	const c = new HubConnection({
		url: `ws://127.0.0.1:${hub.port}/agent`,
		auth: () => ({ t: "auth", v: 1, deviceId: device.id, token: over.token ?? device.token, session: { id: over.sessionId ?? "s1" }, state: {} }),
		onReady: (m) => ready.push(m),
		onMessage: (m) => messages.push(m),
		onState: (s, code) => states.push([s, code]),
		delay: () => 20,
		...over,
	});
	return { c, states, ready, messages };
}

test("auth is the first frame; ready → connected; frames before ready are dropped; cmd frames reach onMessage", async () => {
	hub.mark();
	const { c, states, ready, messages } = connect();
	assert.equal(c.send({ t: "state", early: true }), false);
	c.start();
	await until(() => ready.length, 5000, "ready");
	assert.equal(states[0][0], "connecting");
	assert.equal(states.at(-1)![0], "connected");
	assert.equal(hub.since()[0].t, "auth");
	assert.equal(ready[0].hub.name, "Test Hub");
	assert.equal(c.send({ t: "state", status: "idle" }), true);
	await hub.waitFor((f: any) => f.t === "state" && f.status === "idle");
	assert.ok(!hub.since().some((f: any) => f.early));
	hub.setViewers(2);
	await until(() => messages.find((m) => m.t === "viewers"), 5000, "viewers");
	await c.stop();
});

test("nothing from the hub for idleMs → drop and reconnect", async () => {
	hub.mark();
	hub.silent = true;
	const { c, ready, states } = connect({ pingMs: 1000, idleMs: 150, sessionId: "s-idle" });
	c.start();
	await until(() => ready.length >= 2, 5000, "reconnect after idle");
	hub.silent = false;
	assert.match(c.lastError!, /no data from the hub/);
	assert.ok(states.some(([s]) => s === "retrying"));
	await c.stop();
});

for (const [code, state] of [
	[4401, "unauthorized"],
	[4403, "revoked"],
	[4409, "replaced"],
	[4426, "unsupported"],
] as const) {
	test(`close ${code} stops retrying (${state})`, async () => {
		const { c, ready, states } = connect({ sessionId: `s-${code}` });
		c.start();
		await until(() => ready.length, 5000, "ready");
		hub.mark();
		const peer = hub.authed().find((p: any) => p.sid.endsWith(`s-${code}`));
		peer.close(code, "x");
		await until(() => states.at(-1)![0] === state, 5000, state);
		assert.equal(states.at(-1)![1], code);
		assert.equal(c.retryTimer, undefined, "no retry scheduled");
		assert.equal(hub.since().filter((f: any) => f.t === "auth").length, 0);
		assert.equal(c.stopped, true);
		assert.ok(c.lastError);
		await c.stop();
	});
}

test("bad token: hub closes 4401", async () => {
	const { c, states } = connect({ token: "wrong", sessionId: "s-bad" });
	c.start();
	await until(() => states.at(-1)![0] === "unauthorized", 5000, "unauthorized");
	await c.stop();
});

test("other closes retry with backoff and re-auth", async () => {
	const { c, ready } = connect({ sessionId: "s-retry" });
	c.start();
	await until(() => ready.length, 5000, "ready");
	hub.authed().find((p: any) => p.sid.endsWith("s-retry")).close(1012, "restart");
	await until(() => ready.length === 2, 5000, "second ready");
	assert.equal(c.attempt, 0, "attempt counter reset after ready");
	await c.stop();
});

for (const reason of ["off", "detach"] as const) test(`stop('${reason}') sends bye before closing and stops retries`, async () => {
	hub.mark();
	const sessionId = `s-bye-${reason}`;
	const { c, ready } = connect({ sessionId });
	c.start();
	await until(() => ready.length, 5000, "ready");
	await c.stop(reason);
	const frames = hub.since();
	assert.deepEqual(frames.at(-1), { t: "bye", reason });
	await until(() => hub.events.some((e: any) => e.type === "client-close" && e.peer.sid?.endsWith(sessionId)), 2000, "client close");
	assert.equal(c.send({ t: "ping" }), false);
	assert.equal(c.stopped, true);
	assert.equal(c.retryTimer, undefined);
});

// ---------- deterministic timing: fake WebSocket and fake timers ----------

class FakeWS {
	static all: FakeWS[] = [];
	url: string;
	readyState = 0;
	sent: any[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((ev: { data: string }) => void) | null = null;
	onclose: ((ev: { code: number; reason: string }) => void) | null = null;
	closeListeners: (() => void)[] = [];
	constructor(url: string) {
		this.url = url;
		FakeWS.all.push(this);
	}
	send(text: string) {
		this.sent.push(JSON.parse(text));
	}
	addEventListener(type: string, fn: () => void) {
		if (type === "close") this.closeListeners.push(fn);
	}
	close(code = 1000) {
		this.hubCloses(code, "");
	}
	// test side
	opens() {
		this.readyState = 1;
		this.onopen?.();
	}
	receives(msg: object) {
		this.onmessage?.({ data: JSON.stringify(msg) });
	}
	hubCloses(code: number, reason: string) {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.onclose?.({ code, reason });
		for (const fn of this.closeListeners) fn();
	}
}

function fakeClock() {
	let now = 0;
	let n = 0;
	let tasks: { id: number; at: number; every?: number; fn: () => void }[] = [];
	const add = (fn: () => void, ms: number, every?: number) => {
		const id = ++n;
		tasks.push({ id, at: now + ms, every, fn });
		return id;
	};
	const remove = (id: unknown) => {
		tasks = tasks.filter((t) => t.id !== id);
	};
	return {
		timers: { setTimeout: (fn: () => void, ms: number) => add(fn, ms), clearTimeout: remove, setInterval: (fn: () => void, ms: number) => add(fn, ms, ms), clearInterval: remove },
		advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const t = tasks.filter((x) => x.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
				if (!t) break;
				now = t.at;
				if (t.every) t.at += t.every;
				else remove(t.id);
				t.fn();
			}
			now = end;
		},
		pending: () => tasks.length,
	};
}

function fakeConnection(over: Partial<HubConnectionOptions> = {}) {
	FakeWS.all = [];
	const clock = fakeClock();
	const states: ConnState[] = [];
	const c = new HubConnection({
		url: "ws://hub/agent",
		auth: () => ({ t: "auth" }),
		onReady: () => {},
		onMessage: () => {},
		onState: (s) => states.push(s),
		WebSocketImpl: FakeWS as any,
		timers: clock.timers,
		...over,
	});
	return { c, clock, states, sockets: FakeWS.all };
}

test("ping every 20 s; each pong keeps the socket past the 45 s idle limit; silence for 45 s drops and reconnects", () => {
	const { c, clock, states, sockets } = fakeConnection({ delay: () => 1000 });
	c.start();
	sockets[0].opens();
	assert.deepEqual(sockets[0].sent, [{ t: "auth" }]);
	sockets[0].receives({ t: "ready" });
	assert.equal(c.state, "connected");
	for (let i = 1; i <= 6; i++) {
		clock.advance(20_000);
		assert.equal(sockets[0].sent.filter((f) => f.t === "ping").length, i);
		sockets[0].receives({ t: "pong" });
	}
	assert.equal(sockets.length, 1, "120 s with pongs: no reconnect");
	clock.advance(44_999);
	assert.equal(sockets.length, 1);
	assert.equal(c.state, "connected");
	clock.advance(1);
	assert.equal(c.state, "retrying");
	assert.equal(c.lastError, "no data from the hub for 45 s");
	assert.equal(sockets[0].readyState, 3, "the silent socket is closed");
	clock.advance(1000);
	assert.equal(sockets.length, 2, "reconnected after the backoff delay");
	sockets[1].opens();
	sockets[1].receives({ t: "ready" });
	assert.deepEqual(states, ["connecting", "connected", "retrying", "retrying", "connected"]);
	void c.stop();
	assert.equal(clock.pending(), 0);
});

test("unreachable hub: each failed attempt waits delay(attempt) and only changes state; stop() ends the loop", () => {
	const delays: number[] = [];
	const { c, clock, states, sockets } = fakeConnection({ delay: (a) => (delays.push(a), [1000, 2000, 5000][Math.min(a, 2)]) });
	c.start();
	sockets[0].hubCloses(1006, "");
	assert.equal(c.state, "retrying");
	assert.match(c.lastError!, /could not connect to ws:\/\/hub\/agent/);
	clock.advance(999);
	assert.equal(sockets.length, 1);
	clock.advance(1);
	assert.equal(sockets.length, 2);
	sockets[1].hubCloses(1006, "");
	clock.advance(1999);
	assert.equal(sockets.length, 2);
	clock.advance(1);
	assert.equal(sockets.length, 3);
	sockets[2].hubCloses(1006, "");
	assert.deepEqual(delays, [0, 1, 2]);
	assert.deepEqual(states, ["connecting", "retrying", "retrying", "retrying", "retrying", "retrying"]);
	void c.stop();
	clock.advance(60_000);
	assert.equal(sockets.length, 3);
	assert.equal(clock.pending(), 0);
});

test("a socket that never opens is dropped after connectTimeoutMs and retried", () => {
	const { c, clock, sockets } = fakeConnection({ delay: () => 500, connectTimeoutMs: 10_000 });
	c.start();
	clock.advance(9_999);
	assert.equal(c.state, "connecting");
	clock.advance(1);
	assert.equal(c.state, "retrying");
	assert.equal(sockets[0].readyState, 3);
	clock.advance(500);
	assert.equal(sockets.length, 2);
	void c.stop();
});

test("the hub's close reason reaches lastError without control characters", () => {
	const { c, sockets } = fakeConnection({ delay: () => 500 });
	c.start();
	sockets[0].opens();
	sockets[0].receives({ t: "ready" });
	sockets[0].hubCloses(1011, "\x1b[2J\x1b]0;pwned\x07bye\r\n");
	assert.equal(c.lastError, "connection closed (1011 [2J]0;pwnedbye)");
	void c.stop();
});
