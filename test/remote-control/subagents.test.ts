import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlDirectoryReady, readJsonFile, readBounded, resumeFileMatches, STATUS_MAX_BYTES } from "../../lib/remote-control/subagent-files.ts";
import { inspect } from "node:util";
import { test } from "node:test";
import { answerPrompt, NOT_AVAILABLE, PING_TIMEOUT_MS, RPC_READY, Subagents, type SubagentsDeps } from "../../lib/remote-control/subagents.ts";
import type { SubagentsValue } from "../../lib/remote-control/subagent-runs.ts";
import { fakeTimers, fixture, flush } from "./subagent-helpers.ts";

/** pi's event bus with an optional stand-in for pi-subagents' RPC bridge (its request/reply contract). */
function bus() {
	const handlers = new Map<string, Set<(d: any) => void>>();
	const b = {
		requests: [] as any[],
		installed: false,
		statusRuns: [] as string[],
		deferred: new Set<string>(),
		replies: {} as Record<string, (params: any) => any>,
		on(name: string, fn: (d: any) => void) {
			if (!handlers.has(name)) handlers.set(name, new Set());
			handlers.get(name)!.add(fn);
			return () => handlers.get(name)!.delete(fn);
		},
		emit(name: string, data: any) {
			for (const fn of [...(handlers.get(name) ?? [])]) fn(data);
			if (name === "subagents:rpc:v1:request" && b.installed) {
				b.requests.push(data);
				if (b.deferred.has(data.method)) return;
				queueMicrotask(() => {
					let reply: any;
					try {
						const fn = b.replies[data.method];
						const result =
							data.method === "ping" ? { version: 1 } : data.method === "status" ? { asyncSnapshot: { runs: b.statusRuns.map((id) => ({ id })) } } : fn ? fn(data.params) : {};
						reply = { version: 1, requestId: data.requestId, success: true, data: result };
					} catch (err: any) {
						reply = { version: 1, requestId: data.requestId, success: false, error: { code: err.code ?? "execution_failed", message: err.message } };
					}
					b.emit(`subagents:rpc:v1:reply:${data.requestId}`, reply);
				});
			}
		},
		count: () => [...handlers.values()].reduce((n, s) => n + s.size, 0),
	};
	return b;
}

const SESSION_A = "/home/u/.pi/agent/sessions/--home-u-work--/2026-11-28T16-20-29-562Z_01a222f5-46fa-77f0-b0a7-7435670b9a37.jsonl";
const SESSION_B = "/home/u/.pi/agent/sessions/--home-u-work--/2026-11-28T16-21-10-575Z_01a222f5-e72f-774a-9380-8d168ef78e75.jsonl";

function setup(o: { sessionFile?: string; statuses?: Record<string, any>; gone?: string[]; branch?: any[]; viewers?: number } = {}) {
	const ft = fakeTimers();
	const b = bus();
	const sent: Array<SubagentsValue | null> = [];
	const user: string[] = [];
	const statuses = { ...(o.statuses ?? {}) };
	const branch = o.branch ?? [];
	const file = o.sessionFile ?? SESSION_A;
	const deps: SubagentsDeps = {
		events: b,
		timers: ft.timers,
		session: () => ({ file, id: "sess-id", cwd: "/home/u/work" }),
		branch: () => branch,
		readJournal: async (_file, max, from = 0) => {
			const buf = Buffer.from(branch.map((e) => JSON.stringify(e) + "\n").join(""));
			return { from, key: "journal", size: buf.length, buf: buf.subarray(from, from + max) };
		},
		authority: async () => ({ stop: true, steer: true }),
		readStatus: async (id) => (statuses[id] ? structuredClone(statuses[id]) : undefined),
		processGone: (st) => (o.gone ?? []).includes(st.runId),
		ownPid: 4242,
		controlReady: async () => true,
		resumeMatches: async () => true,
		childReadable: async (f) => typeof f === "string" && f.startsWith(file.replace(/\.jsonl$/, "/")),
		childReader: () => undefined,
		send: (v) => sent.push(v),
		viewers: () => o.viewers ?? 1,
		sendUserMessage: (t) => user.push(t),
	};
	const s = new Subagents(deps);
	const settle = async (ms = 1200) => {
		await flush();
		for (let i = 0; i < 6; i++) {
			ft.advance(ms / 6);
			await flush();
		}
	};
	return { ft, b, s, sent, user, statuses, branch, settle };
}

const launchEntry = (id: string) => ({ type: "message", id: `t-${id}`, message: { role: "toolResult", toolName: "subagent", content: [], details: { asyncId: id } } });

test("without pi-subagents: one subs null, every command refused, nothing left running", async () => {
	const { s, b, sent, ft, settle } = setup();
	s.start();
	await settle();
	ft.advance(PING_TIMEOUT_MS);
	await flush();
	assert.deepEqual(sent, [null]);
	await settle(5000);
	assert.deepEqual(sent, [null]);
	await assert.rejects(s.command({ t: "sub_stop", run: "x" }), { message: NOT_AVAILABLE });
	s.stop();
	assert.equal(b.count(), 0, "no listeners left");
	assert.equal(ft.pending(), 0, "no timers left");
});

test("pi-subagents loaded after the first ping: its ready event makes subagents available", async () => {
	const { s, b, sent, ft, settle } = setup();
	s.start();
	ft.advance(PING_TIMEOUT_MS);
	await flush();
	assert.deepEqual(sent, [null]);
	b.installed = true;
	b.emit(RPC_READY, { version: 1 });
	await settle();
	assert.deepEqual(sent.at(-1), { runs: [], requests: [] });
});

test("ownership comes from pi-subagents: status ids and this session's records; a foreign run named in the branch is ignored", async () => {
	const mine = fixture("single-running-tool");
	const otherSession = fixture("single-paused"); // recorded with SESSION_B
	const { s, b, sent, settle } = setup({
		statuses: { [mine.runId]: mine, [otherSession.runId]: otherSession },
		branch: [launchEntry(mine.runId), launchEntry(otherSession.runId)],
	});
	b.installed = true;
	s.start();
	await settle();
	assert.deepEqual(sent.at(-1)!.runs.map((r) => r.id), [mine.runId]);
	// pi-subagents' own status vouches for a run whatever its recorded session (an inherited run after a switch).
	b.statusRuns = [otherSession.runId];
	s.scheduleRefresh(0);
	await settle();
	assert.deepEqual(sent.at(-1)!.runs.map((r) => r.id).sort(), [mine.runId, otherSession.runId].sort());
});

test("no own scan: a run that only exists on disk is never listed", async () => {
	const st = fixture("single-running-tool");
	const { s, b, sent, settle } = setup({ statuses: { [st.runId]: st } });
	b.installed = true;
	s.start();
	await settle();
	assert.deepEqual(sent.at(-1), { runs: [], requests: [] });
});

test("workflows: children listed by the newest root that names them; a restarted workflow keeps its children", async () => {
	const oldRoot = fixture("workflow-root-stopped-runtime-replaced");
	const newRoot = fixture("workflow-root-restarted-running");
	const reused = fixture("workflow-child-reused-complete");
	const lane = fixture("workflow-child-lane-complete");
	const statuses = { [oldRoot.runId]: oldRoot, [newRoot.runId]: newRoot, [reused.runId]: reused, [lane.runId]: lane };
	const { s, b, sent, settle } = setup({ sessionFile: oldRoot.sessionId, statuses, branch: [launchEntry(oldRoot.runId)] });
	b.installed = true;
	b.statusRuns = [newRoot.runId, reused.runId, lane.runId];
	s.start();
	await settle();
	const runs = sent.at(-1)!.runs;
	const by = Object.fromEntries(runs.map((r) => [r.id, r]));
	assert.equal(by[reused.runId].parent, newRoot.runId, "pi-subagents recorded the old root; shown under the newest");
	assert.equal(by[lane.runId].parent, newRoot.runId);
	assert.equal(by[oldRoot.runId].state, "stopped");
	assert.equal(by[newRoot.runId].state, "running");
	assert.deepEqual(by[newRoot.runId].can, [], "the root runs in another pi process");
	assert.equal(runs[0].id, newRoot.runId, "active first");
});

test("a run whose process is gone is lost (after a second read); the tick stops once nothing is active", async () => {
	const st = fixture("single-lost-killed");
	const { s, b, sent, ft, settle } = setup({ statuses: { [st.runId]: st }, gone: [st.runId], branch: [launchEntry(st.runId)] });
	b.installed = true;
	s.start();
	await settle();
	assert.equal(sent.at(-1)!.runs[0].state, "lost");
	await settle(3000);
	assert.equal(ft.pending(), 0, "no tick for a lost run");
});

test("live fields refresh on the tick while a run is active; with no viewers they are held back", async () => {
	const st = fixture("single-running-tool");
	const { s, b, sent, statuses, settle } = setup({ statuses: { [st.runId]: st }, branch: [launchEntry(st.runId)], viewers: 0 });
	b.installed = true;
	s.start();
	await settle();
	const n = sent.length;
	statuses[st.runId] = { ...st, steps: [{ ...st.steps[0], turnCount: 7 }] };
	await settle(2500);
	assert.equal(sent.length, n, "a turn count alone is not sent without viewers");
	statuses[st.runId] = { ...st, state: "paused", steps: [{ ...st.steps[0], status: "paused", turnCount: 7 }] };
	await settle(2500);
	assert.equal(sent.at(-1)!.runs[0].state, "paused");
	assert.equal(sent.at(-1)!.runs[0].steps[0].turns, 7);
});

test("attention reasons from pi-subagents' control events", async () => {
	const st = fixture("single-running-tool");
	st.steps[0].activityState = "needs_attention";
	const { s, b, sent, settle } = setup({ statuses: { [st.runId]: st }, branch: [launchEntry(st.runId)] });
	b.installed = true;
	s.start();
	await settle();
	assert.equal(sent.at(-1)!.runs[0].steps[0].attention, "tool_open");
	b.emit("subagent:control-event", { event: { type: "needs_attention", to: "needs_attention", runId: st.runId, index: 0, reason: "tool_failures" } });
	await settle();
	assert.equal(sent.at(-1)!.runs[0].steps[0].attention, "tool_failures");
});

test("commands: unknown run, what `can` allows, RPC parameters and replies", async () => {
	const running = fixture("single-running-tool");
	const paused = fixture("single-paused");
	paused.steps[0].sessionFile = paused.steps[0].sessionFile.replace(SESSION_B.slice(0,-6), SESSION_A.slice(0,-6));
	paused.sessionId = SESSION_A;
	const { s, b, settle } = setup({ statuses: { [running.runId]: running, [paused.runId]: paused }, branch: [launchEntry(running.runId), launchEntry(paused.runId)] });
	b.installed = true;
	b.replies.steer = (p) => ({ details: { steering: { deliveryStatus: p.mode === "follow_up" ? "queued" : "delivered" } } });
	b.replies.resume = () => ({ details: { asyncId: "new-run-1" } });
	b.replies.interrupt = () => {
		throw Object.assign(new Error("Interrupt is unsupported"), { code: "execution_failed" });
	};
	s.start();
	await settle();
	await assert.rejects(s.command({ t: "sub_stop", run: "nope" }), { message: "Unknown run" });
	await assert.rejects(s.command({ t: "sub_get", run: "../x", i: 0 }), { message: "Unknown run" });
	assert.deepEqual(await s.command({ t: "sub_steer", run: running.runId, i: 0, text: "hi", mode: "steer" }), { delivered: true });
	assert.deepEqual(await s.command({ t: "sub_steer", run: running.runId, i: 0, text: "hi", mode: "followUp" }), { delivered: false, note: "queued" });
	const steer = b.requests.filter((r) => r.method === "steer");
	assert.deepEqual(steer[1].params, { id: running.runId, index: 0, message: "hi", mode: "follow_up" });
	await assert.rejects(s.command({ t: "sub_steer", run: running.runId, i: 3, text: "hi" }), { message: "Unknown step" });
	await assert.rejects(s.command({ t: "sub_steer", run: running.runId, i: 0, text: "x".repeat(20_001) }), { message: /longer than 20000/ });
	await assert.rejects(s.command({ t: "sub_steer", run: running.runId, i: 0, text: "  " }), { message: "text is required" });
	await assert.rejects(s.command({ t: "sub_steer", run: paused.runId, i: 0, text: "x" }), { message: "This run cannot be steered now" });
	await assert.rejects(s.command({ t: "sub_pause", run: running.runId }), { message: "Interrupt is unsupported" }, "pi-subagents' error is passed on");
	await assert.rejects(s.command({ t: "sub_resume", run: running.runId, i: 0, text: "x" }), { message: "This run cannot be resumed now" });
	assert.deepEqual(await s.command({ t: "sub_resume", run: paused.runId, i: 0, text: "go on" }), { run: "new-run-1" });
	assert.deepEqual(b.requests.find((r) => r.method === "resume").params, { id: paused.runId, index: 0, message: "go on" });
	assert.ok(!s.records.runs.includes("new-run-1"), "an RPC command reply alone is not a journal grant");
	assert.deepEqual(await s.command({ t: "sub_stop", run: paused.runId }), {});
	await assert.rejects(s.command({ t: "sub_get", run: running.runId, i: 0 }), { message: "This step has no transcript to show" });
});

test("statuses are re-checked (including terminal statuses); a command refreshes a paused run", async () => {
	const done = fixture("single-stopped");
	done.sessionId = SESSION_A;
	const paused = fixture("single-paused");
	paused.sessionId = SESSION_A;
	const reads: string[] = [];
	const { s, b, sent, statuses, settle } = setup({ statuses: { [done.runId]: done, [paused.runId]: paused }, branch: [launchEntry(done.runId), launchEntry(paused.runId)] });
	const readStatus = s.d.readStatus;
	s.d.readStatus = (id, ...args) => (reads.push(id), readStatus(id, ...args));
	b.installed = true;
	s.start();
	await settle();
	s.scheduleRefresh(0);
	await settle();
	assert.equal(reads.filter((id) => id === done.runId).length, 2, "no raw settled status cached across refreshes");
	assert.equal(reads.filter((id) => id === paused.runId).length, 2);
	statuses[paused.runId] = { ...paused, state: "stopped", steps: [{ ...paused.steps[0], status: "stopped" }] };
	await assert.rejects(s.command({ t: "sub_stop", run: paused.runId }), /cannot be stopped/);
	s.scheduleRefresh(0); await settle();
	assert.equal(sent.at(-1)!.runs.find((r) => r.id === paused.runId)!.state, "stopped");
});

test("supervisor requests: pending → sub_answer asks the parent model → answered when pi-subagents journals the reply", async () => {
	const st = fixture("single-waiting-supervisor");
	const req = {
		type: "custom_message",
		id: "m1",
		customType: "subagent_supervisor_request",
		display: true,
		timestamp: new Date(1_000_000).toISOString(),
		details: { requestId: "req-1", reason: "need_decision", expectsReply: true, runId: st.runId, agent: "delegate", childIndex: 0, requestBody: "Pick A or B?" },
	};
	const { s, b, sent, user, branch, settle } = setup({ statuses: { [st.runId]: st }, branch: [launchEntry(st.runId), req] });
	b.installed = true;
	s.start();
	await settle();
	assert.deepEqual(sent.at(-1)!.requests.map((q) => [q.id, q.state]), [["req-1", "pending"]]);
	assert.equal(sent.at(-1)!.runs[0].steps[0].attention, "supervisor");
	await assert.rejects(Promise.resolve().then(() => s.command({ t: "sub_answer", req: "nope", text: "B" })), { message: "Unknown request" });
	assert.deepEqual(await s.command({ t: "sub_answer", req: "req-1", text: "B" }), {});
	assert.equal(user.length, 1);
	assert.equal(user[0], answerPrompt({ id: "req-1", agent: "delegate", run: st.runId }, "B"));
	assert.match(user[0], /subagent_supervisor\(\{ action: "reply", replyTo: "req-1"/);
	assert.ok(user[0].endsWith("\nB"));
	branch.push({ type: "custom", id: "e1", customType: "subagent_supervisor_reply", data: { requestId: "req-1", runId: st.runId, agent: "delegate", childIndex: 0, message: "B", createdAt: 2 } });
	await assert.rejects(s.command({ t: "sub_answer", req: "req-1", text: "late" }), { message: "This request is answered" });
	assert.equal(user.length, 1, "recheck before the next refresh");
	s.appended();
	await settle();
	assert.deepEqual(sent.at(-1)!.requests.map((q) => [q.state, q.reply]), [["answered", "B"]]);
	await assert.rejects(Promise.resolve().then(() => s.command({ t: "sub_answer", req: "req-1", text: "A" })), { message: "This request is answered" });
});

test("foreground runs: reported from tool progress with fg:true, can []; gone when the call ends", async () => {
	const { s, b, sent, settle } = setup();
	b.installed = true;
	s.start();
	await settle();
	s.toolStart("toolu_1", "subagent", { agent: "delegate", label: "fg", async: false });
	b.emit("task:subagent:lifecycle", { id: "fg-run-1", status: "started", mode: "foreground" });
	s.toolUpdate("toolu_1", "subagent", { details: { mode: "single", results: [], progress: [{ index: 0, agent: "delegate", status: "running", toolCount: 0, tokens: 0 }] } });
	await settle();
	const fg = sent.at(-1)!.runs[0];
	assert.deepEqual({ id: fg.id, fg: fg.fg, can: fg.can, label: fg.label, state: fg.state }, { id: "toolu_1", fg: true, can: [], label: "fg", state: "running" });
	s.toolEnd("toolu_1", "subagent");
	await settle();
	assert.deepEqual(sent.at(-1)!.runs, []);
	// Async launches and management calls are not foreground runs.
	s.toolStart("toolu_2", "subagent", { agent: "delegate", async: true });
	s.toolUpdate("toolu_2", "subagent", { details: { mode: "single", asyncId: "a1", progress: [{ index: 0 }] } });
	s.toolStart("toolu_3", "subagent", { action: "status", id: "a1" });
	assert.equal(s.foreground.size, 0);
});

test("stop (detach) drops listeners and timers; start again sends a complete value at once", async () => {
	const st = fixture("single-running-tool");
	const { s, b, sent, ft, settle } = setup({ statuses: { [st.runId]: st }, branch: [launchEntry(st.runId)] });
	b.installed = true;
	s.start();
	await settle();
	const n = sent.length;
	s.stop();
	assert.equal(b.count(), 0);
	assert.equal(ft.pending(), 0);
	await settle(5000);
	assert.equal(sent.length, n, "nothing while detached");
	s.start();
	await settle();
	assert.equal(sent.length, n + 1, "the same value is sent again to a new connection");
	assert.deepEqual(sent.at(-1), sent[n - 1]);
});


const ask = (runId: string) => ({ type: "custom_message", id: "ask", customType: "subagent_supervisor_request", details: { requestId: "req", runId, requestBody: "pick", reason: "need_decision" } });

test("workflow files only group separately authorised runs; two shared files together cannot grant a run", async () => {
	const root = fixture("workflow-root-restarted-running"), child = fixture("single-running-tool");
	child.sessionId = root.sessionId;
	child.parentWorkflowRunId = root.runId;
	root.steps = [{ status: "running", runId: child.runId }];
	const foreign = { ...child, runId: "foreign", sessionId: SESSION_B };
	const { s, b, settle, sent, user } = setup({ sessionFile: root.sessionId, branch: [ask(foreign.runId)], statuses: { [root.runId]: root, [child.runId]: child, foreign } });
	b.statusRuns = [root.runId]; b.installed = true; s.start(); await settle();
	assert.deepEqual(sent.at(-1)!.runs.map((r) => r.id), [root.runId]);
	assert.equal(s.records.requests.get("req")?.run, foreign.runId, "a real journaled request, belonging to another session");
	for (const t of ["sub_pause", "sub_stop", "sub_resume", "sub_steer", "sub_get"]) await assert.rejects(s.command({ t, run: child.runId, i: 0, text: "x" }), /Unknown run/);
	await assert.rejects(s.command({ t: "sub_answer", req: "req", text: "x" }), /Unknown request/);
	assert.deepEqual(user, []);
	assert.ok(b.requests.every((r) => ["ping", "status"].includes(r.method)));
});

test("forked journal with launch and pending request from origin grants neither display nor control", async () => {
	const st = fixture("single-running-tool");
	const { s, b, settle, sent, user } = setup({ sessionFile: SESSION_B, statuses: { [st.runId]: st }, branch: [launchEntry(st.runId), ask(st.runId)] });
	b.installed = true; s.start(); await settle();
	assert.deepEqual(sent.at(-1), { runs: [], requests: [] });
	await assert.rejects(s.command({ t: "sub_answer", req: "req", text: "x" }), /Unknown request/);
	await assert.rejects(s.command({ t: "sub_stop", run: st.runId }), /Unknown run/); assert.deepEqual(user, []);
});

test("64 candidates per refresh; thousands of workflow references create no reads and raw status is not retained", async () => {
	const root = fixture("workflow-root-restarted-running"), template = fixture("single-running-tool");
	root.steps = Array.from({ length: 3000 }, (_, i) => ({ status: "running", runId: `child-${i}` }));
	const { s, b, statuses, settle } = setup({ statuses: { [root.runId]: root } });
	b.statusRuns = [root.runId, ...Array.from({ length: 100 }, (_, i) => `ok-${i}`)];
	for (const id of b.statusRuns.slice(1)) statuses[id] = { ...template, runId: id, unused: "RAW-STATUS-ONLY" };
	const reads: string[] = [], read = s.d.readStatus;
	s.d.readStatus = (id, ...rest) => (reads.push(id), read(id, ...rest));
	b.installed = true; s.start(); await settle(600);
	await new Promise((done) => setImmediate(done)); // Drain the entire async refresh, not the fake tick.
	assert.equal(reads.length, 64); assert.equal(reads.some((id) => id.startsWith("child-")), false);
	const { d, gate, ...held } = s;
	assert.doesNotMatch(inspect(held, { depth: null }), /RAW-STATUS-ONLY/);
});

test("malformed status is dropped on its own, including stale controls and wrong nested field types", async () => {
	const st = fixture("single-running-tool");
	const { s, b, settle, statuses } = setup({ statuses: { ok: { ...st, runId: "ok" }, bad: { ...st, runId: "bad" } } });
	b.statusRuns = ["bad", "ok"]; b.installed = true; s.start(); await settle();
	assert.equal(s.value?.runs.length, 2);
	for (const malformed of [{ state: { toString: 2 } }, { state: 1 }, { steps: "broken" }, { steps: [{ ...st.steps[0], tokens: { window: {} } }] }]) {
		statuses.bad = { ...st, runId: "bad", ...malformed };
		await s.refresh(); assert.deepEqual(s.value?.runs.map((r) => r.id), ["ok"]);
		await assert.rejects(s.command({ t: "sub_pause", run: "bad" }), /Unknown run/);
	}
});

test("current policy gates both commands and capabilities; steer needs an explicit receipt", async () => {
	const st = fixture("single-running-tool");
	const { s, b, settle } = setup({ statuses: { [st.runId]: st } });
	b.statusRuns = [st.runId]; b.installed = true; s.start(); await settle();
	const steer = { t: "sub_steer", run: st.runId, text: "hello" }, stop = { t: "sub_stop", run: st.runId };
	assert.deepEqual(await s.command(steer), { delivered: false, note: "unconfirmed" });
	s.d.authority = async () => ({ stop: false, steer: false });
	const count = b.requests.length;
	await assert.rejects(s.command(stop), /Stopping agents needs the terminal on this device/);
	await assert.rejects(s.command(steer), /Steering agents needs the terminal on this device/);
	assert.equal(b.requests.length, count);
	await s.refresh(); assert.deepEqual(s.value!.runs[0].can, ["pause"]); assert.deepEqual(s.value!.runs[0].steps[0].can, []);
});

test("rejected commands leave held data intact; a finished transcript can still be read without a tick", async () => {
	const st = fixture("single-running-tool"); st.state = st.steps[0].status = "complete";
	const { s, b, settle } = setup({ statuses: { [st.runId]: st } });
	const buf = Buffer.from('{"id":"m","type":"message","message":{"role":"user","content":"kept"}}\n');
	s.d.childReader = () => async (from) => ({ buf: from < 0 ? buf : Buffer.alloc(0), from: from < 0 ? 0 : from, size: buf.length, key: "1" });
	b.statusRuns = [st.runId]; b.installed = true; s.start(); await settle();
	const cmd = { t: "sub_get", run: st.runId, i: 0 };
	const before = await s.command(cmd); assert.equal((before as any).items[0].text, "kept");
	for (const rejected of [{ t: "sub_stop" }, { t: "sub_resume", i: 99, text: "x" }, { t: "sub_resume", i: 0, text: " " }]) {
		await assert.rejects(s.command({ run: st.runId, ...rejected }));
		assert.deepEqual(await s.command(cmd), before);
	}
});

test("detach cancels outstanding ping/status/command RPCs and new attachment reports without another event", async () => {
	const st = fixture("single-running-tool");
	const { s, b, ft, sent, settle } = setup({ statuses: { [st.runId]: st } });
	b.statusRuns = [st.runId]; b.installed = true; b.deferred.add("ping"); s.start();
	s.stop(); assert.equal(b.count(), 0); assert.equal(ft.pending(), 0);
	b.deferred.clear(); s.start(); await settle();
	const n = sent.length; b.deferred.add("status"); b.deferred.add("interrupt");
	const paused = s.command({ t: "sub_pause", run: st.runId });
	// Route (a) asks for fresh RPC evidence, then dispatches the interrupt.
	await flush();
	const proof = b.requests.at(-1); assert.equal(proof.method, "status");
	b.emit(`subagents:rpc:v1:reply:${proof.requestId}`, { success: true, data: { asyncSnapshot: { runs: [{ id: st.runId }] } } });
	await flush();
	assert.equal(b.requests.at(-1).method, "interrupt");
	const pending = s.refresh();
	const late = b.requests.at(-1); assert.equal(late.method, "status");
	s.stop(); assert.equal(b.count(), 0); assert.equal(ft.pending(), 0);
	b.deferred.clear(); s.start();
	b.emit(`subagents:rpc:v1:reply:${late.requestId}`, { success: true, data: { asyncSnapshot: { runs: [] } } });
	await assert.rejects(paused, { message: NOT_AVAILABLE }); await pending; await settle();
	assert.equal(sent.length, n + 1); assert.deepEqual(sent.at(-1)!.runs.map((r) => r.id), [st.runId]);
});

test("only launch events naming this session grant runs; mixed-step commands verify the selected step", async () => {
	const st = fixture("single-running-tool"); st.steps.push({ ...st.steps[0], status: "complete" });
	const { s, b, settle, statuses } = setup({ statuses: { mine: { ...st, runId: "mine" }, other: { ...st, runId: "other" } } });
	b.installed = true; s.start();
	b.emit("subagent:async-started", { id: "mine", sessionId: SESSION_A });
	b.emit("subagent:async-started", { id: "other", sessionId: SESSION_B });
	await settle();
	assert.deepEqual(s.value!.runs.map((r) => r.id), ["mine"]);
	const count = b.requests.length;
	await assert.rejects(s.command({ t: "sub_steer", run: "mine", i: 1, text: "hi" }), /This step cannot be steered now/);
	assert.equal(b.requests.length, count);
	statuses.mine.state = "paused"; statuses.mine.steps[0].status = "stopped";
	await s.refresh();
	await assert.rejects(s.command({ t: "sub_resume", run: "mine", i: 0, text: "hi" }), /This step cannot be resumed now/);
});

test("stopping aborts a deferred file refresh; its late completion cannot overwrite the new generation", async () => {
	const st = fixture("single-running-tool");
	const { s, b, ft, sent, settle } = setup({ statuses: { [st.runId]: st } });
	b.installed = true; b.statusRuns = [st.runId];
	const read = s.d.readStatus;
	let unblock!: (st: any) => void, signal!: AbortSignal;
	s.d.readStatus = (_id, _budget, abort) => { signal = abort; return new Promise((resolve) => { unblock = resolve; }); };
	s.start(); await settle(); assert.equal(signal.aborted, false);
	s.stop(); assert.equal(signal.aborted, true); assert.equal(ft.pending(), 0);
	s.d.readStatus = read; b.statusRuns = []; s.start(); await settle();
	unblock(st); await flush(); assert.deepEqual(sent, [{ runs: [], requests: [] }]);
});

test("journal-only answer rechecks the narrowed grant and terminal run state before sending", async () => {
	const st = fixture("single-running-tool");
	const { s, b, statuses, user, settle } = setup({ statuses: { [st.runId]: st }, branch: [ask(st.runId)] });
	b.installed = true; s.start(); await settle();
	const answer = { t: "sub_answer", req: "req", text: "ok" };
	statuses[st.runId] = { ...st, sessionId: SESSION_B };
	await assert.rejects(s.command(answer), /Unknown run/);
	statuses[st.runId] = { ...st, state: "complete" };
	await assert.rejects(s.command(answer), /This request is expired/);
	assert.deepEqual(user, []);
});

test("outside session file is never offered to the transcript opener", async () => {
	const st = fixture("single-running-tool"); st.steps[0].sessionFile = "/another/session.jsonl";
	const { s, b, settle } = setup({ statuses: { [st.runId]: st } });
	b.statusRuns = [st.runId]; b.installed = true; s.start(); await settle();
	s.d.childReader = () => assert.fail("outside session folder");
	assert.equal(s.value!.runs[0].steps[0].transcript, false);
	await assert.rejects(s.command({ t: "sub_get", run: st.runId }), /This step has no transcript to show/);
});

test("RPC errors carry no pi-subagents control or format characters", async () => {
	const { s, b, settle } = setup(); b.installed = true; s.start(); await settle();
	b.replies.stop = () => { throw new Error("oops\x1b[31m\u202e\x07"); };
	await assert.rejects(s.rpc("stop", { id: "fake" }), (err: Error) => err.message.includes("oops") && !/[\p{Cc}\p{Cf}]/u.test(err.message));
});

test("each decision rechecks the journal owner; losing the grant during a command or rebuild prevents dispatch", async () => {
	const st = fixture("single-running-tool");
	const { s, b, statuses, settle, branch } = setup({ statuses: { [st.runId]: st }, branch: [launchEntry(st.runId)] });
	b.installed = true; s.start(); await settle();
	const pause = () => s.command({ t: "sub_pause", run: st.runId });
	statuses[st.runId] = { ...st, sessionId: SESSION_B };
	await assert.rejects(pause(), /Unknown run/);
	await assert.rejects(s.command({ t: "sub_get", run: st.runId }), /Unknown run/);
	statuses[st.runId] = st;
	const read = s.d.readStatus, pending = Promise.withResolvers<any>();
	s.d.readStatus = () => pending.promise;
	const cmd = pause(); s.d.readStatus = read;
	statuses[st.runId] = { ...st, sessionId: SESSION_B }; await s.refresh();
	pending.resolve(st); await assert.rejects(cmd, /Unknown run/);
	statuses[st.runId] = st; await s.refresh();
	const stale = Promise.withResolvers<any>(); s.d.readStatus = () => stale.promise;
	const rebuild = s.refresh(); await flush();
	const racing = pause();
	branch.length = 0; s.branchChanged(); stale.resolve(st); await rebuild;
	await assert.rejects(racing, /Unknown run/);
	assert.equal(s.owned.size, 0); assert.ok(!b.requests.some((r) => r.method === "interrupt"));
});

test("preflight rejects a replaced control directory and FIFO status without invoking pi-subagents", { timeout: 2000 }, async (t) => {
	const st = fixture("single-running-tool"), root = mkdtempSync(join(tmpdir(), "rc-preflight-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, st.runId), control = join(dir, "control"), status = join(dir, "status.json");
	mkdirSync(control, { recursive: true }); writeFileSync(status, JSON.stringify(st));
	const { s, b } = setup({ branch: [launchEntry(st.runId)] });
	s.d.controlReady = (id, signal) => controlDirectoryReady(root, id, signal);
	s.d.readStatus = (_id, budget, signal) => readJsonFile(status, STATUS_MAX_BYTES, budget, signal);
	b.installed = true; s.start(); await flush(); await s.refresh();
	assert.ok(s.value?.runs[0].can.includes("pause"));
	rmSync(control, { recursive: true }); symlinkSync(root, control);
	for (const action of ["pause", "stop", "steer"]) await assert.rejects(s.command({ t: `sub_${action}`, run: st.runId, text: "test" }), /control directory/);
	rmSync(control); mkdirSync(control); rmSync(status); execFileSync("mkfifo", [status]);
	const start = performance.now(); await assert.rejects(s.command({ t: "sub_pause", run: st.runId }), /Unknown run/);
	assert.ok(performance.now() - start < 500); assert.ok(b.requests.every((r) => ["status", "ping"].includes(r.method)));
});

test("resume needs a readable contained step file at refresh and dispatch, including the package recovery descriptor", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rc-resume-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const folder = join(root, "parent"), file = join(folder, "session.jsonl"), st = fixture("single-paused");
	mkdirSync(folder); st.steps[0].sessionFile = file;
	const { s, b } = setup({ sessionFile: folder + ".jsonl", statuses: { [st.runId]: st } });
	s.d.childReadable = async (path, signal) => path.startsWith(folder + "/") && !!await readBounded(path, 0, 0, signal);
	s.d.resumeMatches = (id, f, budget, signal) => resumeFileMatches(join(root, "async-subagent-runs"), id, f, budget, signal);
	b.installed = true; b.statusRuns = [st.runId]; s.start(); await flush(); await s.refresh();
	const step = () => s.value!.runs[0].steps[0];
	assert.deepEqual(step().can, []); writeFileSync(file, ""); await s.refresh(); assert.deepEqual(step().can, []);
	const launch = join(root, "async-subagent-launches", st.runId); mkdirSync(launch, { recursive: true });
	const descriptor = join(launch, "recovery-descriptor.json");
	const valid = JSON.stringify({ sourceRunId: st.runId, sessionFile: file });
	writeFileSync(descriptor, valid); await s.refresh(); assert.deepEqual(step().can, ["resume"]);
	const resume = () => s.command({ t: "sub_resume", run: st.runId, i: 0, text: "resume" });
	rmSync(descriptor); await assert.rejects(resume(), /cannot be resumed/); writeFileSync(descriptor, valid);
	rmSync(file); symlinkSync(root, file); await assert.rejects(resume(), /cannot be resumed/); await s.refresh(); assert.deepEqual(step().can, []);
	rmSync(file); writeFileSync(file, ""); await s.refresh();
	writeFileSync(descriptor, JSON.stringify({ sourceRunId: st.runId, sessionFile: join(root, "outside.jsonl") }));
	await assert.rejects(resume(), /cannot be resumed/); await s.refresh(); assert.deepEqual(step().can, []);
	assert.ok(!b.requests.some((r) => r.method === "resume"));
});

test("in-memory journal and foreground progress do not grant; session-named launch survives reconnect, not replacement", async () => {
	const st = fixture("single-running-tool"); st.sessionId = "no-session";
	const { s, b, branch, settle } = setup({ statuses: { [st.runId]: st }, branch: [ask(st.runId)] });
	s.d.session = () => ({ file: null, id: "no-session", cwd: "/tmp" });
	b.installed = true; s.start(); await settle(); assert.deepEqual(s.value, { runs: [], requests: [] });
	s.toolStart("call", "subagent", {}); b.emit("task:subagent:lifecycle", { id: st.runId, status: "started" });
	s.toolUpdate("call", "subagent", { details: { runId: st.runId, progress: [{ status: "running" }] } });
	await s.refresh(); assert.deepEqual(s.value!.runs.map((r) => [r.id, r.fg]), [["call", true]]);
	assert.deepEqual(s.value!.requests, []); for (const id of ["call", st.runId]) await assert.rejects(s.command({ t: "sub_get", run: id }), /Unknown run/);
	s.toolEnd("call", "subagent"); branch.length = 0; b.emit("subagent:async-started", { id: st.runId, sessionId: st.sessionId });
	s.stop(); s.start(); await settle(); assert.deepEqual(s.value!.runs.map((r) => r.id), [st.runId]);
	s.endSession(); s.start(); await settle(); assert.deepEqual(s.value!.runs, []);
});

test("byte and count budget continuations reach unseen candidates even after an empty report", async () => {
	const st = fixture("single-running-tool"), { s, b, ft } = setup();
	b.installed = true; b.statusRuns = Array.from({ length: 90 }, (_, n) => `run-${n}`);
	const reads: string[] = [];
	s.d.readStatus = async (id, budget) => {
		reads.push(id);
		if (Number(id.slice(4)) < 8) { budget.remaining -= STATUS_MAX_BYTES; return undefined; }
		return id === "run-89" ? { ...st, runId: id } : undefined;
	};
	s.start(); await flush();
	for (let n = 0; n < 6 && !s.value?.runs.length; n++) { ft.advance(1000); await new Promise((done) => setImmediate(done)); }
	assert.deepEqual(reads, b.statusRuns); assert.deepEqual(s.value!.runs.map((r) => r.id), ["run-89"]);
});

test("no more than two concurrent child transcript reads across step keys", async () => {
	const st = fixture("single-running-tool"); st.steps = Array.from({ length: 6 }, () => ({ ...st.steps[0] }));
	const { s, b, settle } = setup({ statuses: { [st.runId]: st }, branch: [launchEntry(st.runId)] });
	b.installed = true; s.start(); await settle();
	let live = 0, peak = 0; const latch = Promise.withResolvers<void>();
	s.d.childReader = () => async () => { peak = Math.max(peak, ++live); await latch.promise; live--; return { buf: Buffer.alloc(0), key: "x", from: 0, size: 0 }; };
	const pages = Promise.all(st.steps.map((_: unknown, i: number) => s.command({ t: "sub_get", run: st.runId, i })));
	await new Promise((done) => setImmediate(done)); assert.equal(live, 2);
	latch.resolve(); await pages; assert.equal(peak, 2);
});

test("answer cannot relay an old running observation after a refresh expires that request", async () => {
	const st = fixture("single-running-tool"), { s, b, statuses, user, settle } = setup({ statuses: { [st.runId]: st }, branch: [ask(st.runId)] });
	b.installed = true; s.start(); await settle();
	const read = s.d.readStatus, old = Promise.withResolvers<any>(); s.d.readStatus = () => old.promise;
	const cmd = s.command({ t: "sub_answer", req: "req", text: "late" });
	s.d.readStatus = read; statuses[st.runId] = { ...st, state: "complete" }; await s.refresh();
	assert.equal(s.value!.requests[0].state, "expired"); statuses[st.runId] = st; old.resolve(st);
	await assert.rejects(cmd, /This request is expired/); assert.deepEqual(user, []);
});

test("raw queued step is displayed pending but cannot be steered", async () => {
	const st = fixture("single-running-tool"); st.steps.push({ ...st.steps[0], status: "queued" });
	const { s, b, settle } = setup({ statuses: { [st.runId]: st }, branch: [launchEntry(st.runId)] }); b.installed = true; s.start(); await settle();
	assert.deepEqual(s.value!.runs[0].steps.map((r) => [r.status, r.can]), [["running", ["steer"]], ["pending", []]]);
	await assert.rejects(s.command({ t: "sub_steer", run: st.runId, i: 1, text: "wait" }), /This step cannot be steered now/);
	assert.ok(!b.requests.some((r) => r.method === "steer"));
});

test("RPC-only grant must still be listed at dispatch; journal-only grant is rechecked after a transcript read", async () => {
	const st = fixture("single-running-tool"), { s, b, branch, statuses, settle } = setup({ statuses: { [st.runId]: st } });
	b.statusRuns = [st.runId]; b.installed = true; s.start(); await settle();
	b.statusRuns = []; await assert.rejects(s.command({ t: "sub_pause", run: st.runId }), /Unknown run/);
	assert.ok(!b.requests.some((r) => r.method === "interrupt"));
	branch.push(launchEntry(st.runId)); await s.refresh();
	const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	s.d.childReader = () => async () => { reading.resolve(); await release.promise; return { buf: Buffer.alloc(0), size: 0, from: 0, key: "k" }; };
	const get = s.command({ t: "sub_get", run: st.runId }); await reading.promise;
	statuses[st.runId] = { ...st, sessionId: SESSION_B }; release.resolve(); await assert.rejects(get, /Unknown run/);
});

test("journal-only grants require the run-bearing branch entry on disk at refresh and dispatch", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rc-parent-journal-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = join(root, "session.jsonl"), st = { ...fixture("single-running-tool"), runId: "mine", sessionId: file };
	const entry = launchEntry("mine"), other = launchEntry("else");
	const header = JSON.stringify({ type: "session", id: "sess-id" }) + "\n";
	const { s, b } = setup({ sessionFile: file, statuses: { mine: st }, branch: [entry] });
	s.d.readJournal = readBounded; b.installed = true; s.start(); await flush(); await s.refresh();
	assert.deepEqual(s.value!.runs, [], "assigned filename is not a persisted journal");
	const wrongRow = { ...other, id: entry.id };
	writeFileSync(file, header + JSON.stringify(wrongRow) + "\n" + JSON.stringify({ ...entry, id: "off-branch" }) + "\n");
	await s.refresh(); assert.deepEqual(s.value!.runs, [], "disk and branch must agree on both entry and run");
	writeFileSync(file, header + JSON.stringify(entry) + "\n"); await s.refresh(); assert.ok(s.owned.has("mine"));
	writeFileSync(file, header + JSON.stringify(wrongRow) + "\n");
	await assert.rejects(s.command({ t: "sub_pause", run: "mine" }), /Unknown run/);
	rmSync(file); execFileSync("mkfifo", [file]);
	await assert.rejects(s.command({ t: "sub_pause", run: "mine" }), /Unknown run/);
	await s.refresh(); assert.deepEqual(s.value!.runs, []); assert.ok(!b.requests.some((r) => r.method === "interrupt"));
});

test("a large persisted journal is indexed in bounded continuations even with no displayed runs", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "rc-journal-continued-")); t.after(() => rmSync(root, { recursive: true, force: true }));
	const file = join(root, "parent.jsonl"), entry = launchEntry("last");
	writeFileSync(file, JSON.stringify({ type: "message", unrelated: "x".repeat(STATUS_MAX_BYTES + 100) }) + "\n" + JSON.stringify(entry) + "\n");
	const { s, b } = setup({ sessionFile: file, statuses: { last: { ...fixture("single-running-tool"), runId: "last", sessionId: file } }, branch: [entry] });
	s.d.readJournal = readBounded; b.installed = true; s.start(); await flush(); await s.refresh();
	assert.deepEqual(s.value!.runs, []); assert.notEqual(s.tick, undefined);
	await s.refresh(); assert.deepEqual(s.value!.runs.map((r) => r.id), ["last"]);
});

test("new RPC, launch and journal candidates aren't lost behind an unfinished scan; live grants are read first on every pass", async () => {
	const template = fixture("single-running-tool"), ids = Array.from({ length: 150 }, (_, n) => `done-${n}`);
	const { s, b, statuses, branch, ft } = setup({ branch: ids.map(launchEntry) });
	for (const id of ids) statuses[id] = { ...template, state: "complete", runId: id };
	const reads: string[] = [], read = s.d.readStatus;
	s.d.readStatus = (id, ...rest) => (reads.push(id), read(id, ...rest));
	const tick = async () => { ft.advance(1000); await new Promise((r) => setImmediate(r)); };
	b.installed = true; s.start(); await flush(); await tick(); assert.equal(reads.length, 64);
	for (const id of ["rpc-new", "launch-new", "journal-new"]) statuses[id] = { ...template, runId: id };
	b.statusRuns = ["rpc-new"]; b.emit("subagent:async-started", { id: "launch-new", sessionId: SESSION_A }); branch.push(launchEntry("journal-new"));
	let at = reads.length; await tick();
	assert.deepEqual(new Set(reads.slice(at, at + 2)), new Set(["rpc-new", "launch-new"]));
	for (const id of ["rpc-new", "launch-new", "journal-new"]) assert.ok(s.owned.has(id), id);
	statuses["launch-new"].steps = [{ ...template.steps[0], turnCount: 123 }];
	at = reads.length; await tick(); assert.deepEqual(new Set(reads.slice(at, at + 2)), new Set(["rpc-new", "launch-new"]));
	assert.equal(s.owned.get("launch-new")!.run.steps[0].turns, 123);
	assert.ok(ids.every((id) => reads.includes(id))); assert.notEqual(s.tick, undefined);
});

test("deferred status keeps its last projection until validated, but cannot bypass command preflight", async () => {
	const template = fixture("single-running-tool"), { s, b, statuses } = setup();
	for (const id of ["first", "deferred"]) statuses[id] = { ...template, runId: id };
	b.installed = true; b.statusRuns = ["first", "deferred"]; s.start(); await flush(); await s.refresh();
	const before = structuredClone(s.owned.get("deferred")!.run), read = s.d.readStatus;
	s.d.readStatus = (id, budget, signal) => {
		if (id === "first") budget.remaining = 1;
		else if (budget.remaining === 1) { budget.exhausted = true; return Promise.resolve(undefined); }
		return read(id, budget, signal);
	};
	await s.refresh(); assert.deepEqual(s.value!.runs.find((r) => r.id === "deferred"), before);
	await s.command({ t: "sub_pause", run: "deferred" });
	statuses.deferred = { state: "invalid" }; await assert.rejects(s.command({ t: "sub_pause", run: "deferred" }), /Unknown run/);
	assert.equal(b.requests.filter((r) => r.method === "interrupt").length, 1);
	await s.refresh(); assert.equal(s.owned.has("deferred"), false);
});
