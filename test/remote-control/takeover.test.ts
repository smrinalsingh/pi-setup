import assert from "node:assert/strict";
import { test } from "node:test";
import { MOVE_WAIT_MS, SessionEnd, SessionMove, takeSession } from "../../lib/remote-control/takeover.ts";

const session = { sessionId: "terminal", file: "/session.jsonl", pid: 123 };
const requested = { t: "adopt", ...session };

function moving(over: Partial<ConstructorParameters<typeof SessionMove>[0]> = {}) {
	const events: unknown[] = [], requests: object[] = [];
	let now = 0, commits = 0, done!: () => void;
	const finished = new Promise<void>(resolve => { done = resolve; });
	const move = new SessionMove({
		busy: () => false, idle: () => true, blocked: () => false, checkBlocked: async () => false,
		now: () => now, pause: async ms => { now += ms; },
		request: async request => { requests.push(request); },
		state: event => { events.push(event); if (event.state === "failed") done(); },
		commit: () => { commits++; done(); },
		...over,
	});
	return { move, events, requests, commits: () => commits, finished, now: () => now };
}

test("SessionMove accepts before waiting/moving and only adopts and shuts down when idle", async () => {
	let polls = 0;
	const f = moving({ idle: () => ++polls > 3 });
	const accepted = await f.move.prepare(session);
	assert.deepEqual(f.requests, [{ ...requested, check: true }]);
	assert.deepEqual(f.events, []);
	assert.equal(f.move.active, true);
	accepted(true);
	await f.finished;
	assert.deepEqual(f.requests, [{ ...requested, check: true }, requested]);
	assert.deepEqual(f.events, [{ t: "move_state", state: "waiting" }, { t: "move_state", state: "moving" }]);
	assert.equal(f.now(), 300);
	assert.equal(f.commits(), 1);
	assert.equal(f.move.active, true, "do not admit a prompt during shutdown");
});

for (const [reason, deps] of [
	["busy", { busy: () => true }],
	["blocked", { blocked: () => true }],
	["blocked", { checkBlocked: async () => true }],
	["not_available", { request: async () => { throw Error("not_available"); } }],
	["no_daemon", { request: async () => { throw Error("no_daemon"); } }],
] as const) test(`SessionMove refuses ${reason} before accepting (${Object.keys(deps)})`, async () => {
	const f = moving(deps);
	await assert.rejects(f.move.prepare(session), { message: reason });
	assert.deepEqual(f.events, []);
	assert.equal(f.move.active, false);
	assert.equal(f.commits(), 0);
});

test("SessionMove waits at most 120 s without aborting or reserving a slot", async () => {
	const f = moving({ idle: () => false });
	(await f.move.prepare(session))(true);
	await f.finished;
	assert.equal(f.now(), MOVE_WAIT_MS);
	assert.deepEqual(f.requests, [{ ...requested, check: true }]);
	assert.deepEqual(f.events.at(-1), { t: "move_state", state: "failed", reason: "timeout" });
	assert.equal(f.move.active, false);
	assert.equal(f.commits(), 0);
});

test("SessionMove gives up on terminal input or a dialog while waiting", async () => {
	const f = moving({ idle: () => false });
	(await f.move.prepare(session))(true);
	f.move.cancel();
	await f.finished;
	assert.deepEqual(f.events.at(-1), { t: "move_state", state: "failed", reason: "busy" });
	assert.equal(f.commits(), 0);
});

test("SessionMove reports daemon refusal at the adopt stage and leaves the terminal open", async () => {
	const f = moving({ request: async r => { if (!("check" in r)) throw Error("busy"); } });
	const failures: string[] = [];
	(await f.move.prepare(session, reason => failures.push(reason)))(true);
	await f.finished;
	assert.deepEqual(f.events.at(-1), { t: "move_state", state: "failed", reason: "busy" });
	assert.deepEqual(failures, ["busy"]);
	assert.equal(f.commits(), 0);
	assert.equal(f.move.active, false);
});

test("SessionMove does not run after the socket receiving its acceptance has been replaced", async () => {
	const f = moving();
	(await f.move.prepare(session))(false);
	assert.deepEqual(f.requests, [{ ...requested, check: true }]);
	assert.equal(f.move.active, false);
});

function ending(over: Partial<ConstructorParameters<typeof SessionEnd>[0]> = {}) {
	const events: unknown[] = [];
	let now = 0, commits = 0, done!: () => void;
	const finished = new Promise<void>(resolve => { done = resolve; });
	const end = new SessionEnd({
		busy: () => false, idle: () => true,
		now: () => now, pause: async ms => { now += ms; },
		state: event => { events.push(event); done(); },
		commit: () => { commits++; done(); },
		...over,
	});
	return { end, events, commits: () => commits, finished, now: () => now };
}

test("SessionEnd refuses a busy terminal without closing admission", () => {
	const f = ending({ busy: () => true });
	assert.throws(() => f.end.prepare(), { message: "busy" });
	assert.equal(f.end.active, false);
	assert.deepEqual(f.events, []);
	assert.equal(f.commits(), 0);
});

test("SessionEnd gates prompts before the reply and waits until idle after acceptance", async () => {
	let polls = 0;
	const f = ending({ idle: () => ++polls > 3 });
	const accept = f.end.prepare();
	assert.equal(f.end.active, true);
	assert.throws(() => f.end.prepare(), { message: "busy" });
	assert.equal(polls, 0, "polling does not start before the reply");
	accept(true);
	assert.equal(f.commits(), 0);
	await f.finished;
	assert.equal(f.now(), 300);
	assert.equal(f.commits(), 1);
	assert.deepEqual(f.events, []);
	assert.equal(f.end.active, true, "do not admit a prompt during shutdown");
});

test("SessionEnd times out after 120 s without shutdown and reopens admission", async () => {
	let idle = false;
	const f = ending({ idle: () => idle });
	f.end.prepare()(true);
	await f.finished;
	assert.equal(f.now(), 120_000);
	assert.deepEqual(f.events, [{ t: "end_state", state: "failed", reason: "timeout" }]);
	assert.equal(f.commits(), 0);
	assert.equal(f.end.active, false);
	idle = true;
	f.end.prepare()(true);
	await new Promise(setImmediate);
	assert.equal(f.commits(), 1, "another End can be accepted after a timeout");
});

test("SessionEnd does not shut down if the reply was not sent or the session already closed", async () => {
	let idle = true;
	const f = ending({ idle: () => idle });
	f.end.prepare()(false);
	assert.equal(f.end.active, false);
	idle = false;
	f.end.prepare()(true);
	f.end.cancel();
	idle = true;
	await new Promise(setImmediate);
	assert.equal(f.end.active, false);
	assert.equal(f.commits(), 0);
	assert.deepEqual(f.events, []);
});

const hosted = { sessionId: "abc-one", name: "Saved", cwd: "/project", busy: false };
function taking(over: Partial<Parameters<typeof takeSession>[1]> = {}) {
	const events: unknown[] = [];
	return { events, deps: {
		check: async () => { events.push("source idle"); },
		request: async (req: object) => { events.push(req); return "t" in req && req.t === "hosted" ? { sessions: [hosted] } : { file: session.file }; },
		pick: async (choices: string[]) => { events.push(choices); return choices[0]; },
		switchSession: async (file: string) => { events.push(file); return { cancelled: false }; },
		...over,
	} };
}

for (const prefix of [undefined, "abc"]) test(`takeSession ${prefix ? "prefix" : "picker"} releases before switching to the returned file`, async () => {
	const f = taking();
	await takeSession(prefix, f.deps);
	assert.deepEqual(f.events, ["source idle", { t: "hosted" }, ...(prefix ? [] : [["Saved · /project [abc-one]"]]),
		"source idle", { t: "release", sessionId: hosted.sessionId }, session.file]);
});

test("takeSession refuses a busy source, a busy hosted child, or a release race, without switching", async () => {
	const local = taking({ check: async () => { throw Error("busy"); } });
	await assert.rejects(takeSession("abc", local.deps), /busy/);
	assert.deepEqual(local.events, []);
	for (const busy of [false, true]) {
		const target = taking({ request: async r => {
			if ("t" in r && r.t === "hosted") return { sessions: [{ ...hosted, busy }] };
			assert.equal(busy, false, "known streaming child should not receive release");
			throw Error("busy");
		} });
		await assert.rejects(takeSession("abc", target.deps), /busy/);
		assert.equal(target.events.includes(session.file), false);
	}
});

test("takeSession cancelled by a switch leaves the file offline and does not restart it", async () => {
	const f = taking({ switchSession: async () => ({ cancelled: true }) });
	await assert.rejects(takeSession("abc", f.deps), /offline and can be resumed/);
	assert.deepEqual(f.events.at(-1), { t: "release", sessionId: hosted.sessionId });
});
