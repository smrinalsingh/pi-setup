import assert from "node:assert/strict";
import { test } from "node:test";
import {
	agentsStatusLine,
	fitValue,
	mapRunState,
	mapStepStatus,
	MAX_RUNS,
	MAX_STEPS,
	orderRuns,
	runFromForeground,
	runFromStatus,
	type RunContext,
	SUBS_MAX_BYTES,
	type SubRequest,
	type SubRun,
	splitModel,
	stepAttention,
	summarize,
	withoutLiveFields,
} from "../../lib/remote-control/subagent-runs.ts";
import { fixture } from "./subagent-helpers.ts";

const folderOf = (st: any) => st.sessionId.replace(/\.jsonl$/, "/");
const ctxFor = (st: any, o: Partial<RunContext> = {}): RunContext => ({
	lost: false,
	workflowInProcess: false,
	parent: null,
	transcript: (f) => typeof f === "string" && f.startsWith(folderOf(st)),
	...o,
});
const map = (name: string, o: Partial<RunContext> = {}) => {
	const st = fixture(name);
	return runFromStatus(st, ctxFor(st, o))!;
};

test("recorded running single run with an open bash tool → §11.2 run and step", () => {
	const r = map("single-running-tool");
	assert.deepEqual(
		{ ...r, steps: undefined },
		{
			id: "1fcd4f09-e653-4fb7-ad1f-f4c41933ff98",
			mode: "single",
			fg: false,
			state: "running",
			label: "longone",
			parent: null,
			key: null,
			cwd: "/home/u/work",
			startedAt: 1795882832152,
			endedAt: null,
			deadlineAt: 1795884631404,
			error: null,
			can: ["steer", "pause", "stop"],
			steps: undefined,
		},
	);
	assert.deepEqual(r.steps, [
		{
			i: 0,
			agent: "delegate",
			label: "longone",
			status: "running",
			model: "claude-haiku-4-5-20251001",
			thinking: null,
			attention: null,
			tool: { name: "bash", args: "sleep 60", since: 1795882833880 },
			progress: null,
			turns: 1,
			tools: 1,
			tokens: { total: 4218, window: 4078, limit: 200000 },
			lastActivityAt: 1795882833884,
			can: ["steer"],
			transcript: true,
			nested: 0,
		},
	]);
});

test("a step blocked in contact_supervisor needs supervisor attention", () => {
	const s = map("single-waiting-supervisor").steps[0];
	assert.equal(s.attention, "supervisor");
	assert.deepEqual(s.tool, { name: "contact_supervisor", args: "reason=need_decision", since: 1795882834056 });
	assert.equal(s.lastActivityAt, 1795882834057, "fractional ms are floored");
});

test("paused, stopped and timed-out runs; what each accepts", () => {
	const paused = map("single-paused");
	assert.deepEqual({ state: paused.state, can: paused.can, endedAt: paused.endedAt, step: paused.steps[0].status, tool: paused.steps[0].tool }, { state: "paused", can: ["resume", "stop"], endedAt: 1795882884429, step: "paused", tool: null });
	const stopped = map("single-stopped");
	assert.deepEqual({ state: stopped.state, can: stopped.can, error: stopped.error }, { state: "stopped", can: [], error: "Subagent stopped." });
	const timedOut = map("single-timed-out");
	assert.deepEqual(
		{ state: timedOut.state, error: timedOut.error, can: timedOut.can, key: timedOut.key, model: timedOut.steps[0].model, thinking: timedOut.steps[0].thinking },
		{ state: "failed", error: "Subagent timed out after 1800000ms.", can: ["resume"], key: "task-3", model: "claude-opus-5-5", thinking: "xhigh" },
	);
	assert.equal(timedOut.steps[0].transcript, true);
});

test("lost: pi-subagents says running but the process is gone → terminal for display, no actions", () => {
	const r = map("single-lost-killed", { lost: true });
	assert.deepEqual({ state: r.state, can: r.can, endedAt: r.endedAt }, { state: "lost", can: [], endedAt: null });
	// A run pi-subagents already finished is never called lost.
	assert.equal(map("single-paused", { lost: true }).state, "paused");
});

test("workflow roots have no steps; stop only when running in this process; label from the workflow resource", () => {
	const root = map("parallel-workflow-root-complete");
	assert.deepEqual({ mode: root.mode, steps: root.steps, label: root.label, state: root.state, can: root.can }, { mode: "workflow", steps: [], label: "parallel", state: "complete", can: [] });
	const running = map("workflow-root-restarted-running", { workflowInProcess: true });
	assert.deepEqual({ state: running.state, can: running.can, label: running.label }, { state: "running", can: ["stop"], label: "workflow" });
	assert.deepEqual(map("workflow-root-restarted-running").can, []);
	const replaced = map("workflow-root-stopped-runtime-replaced");
	assert.deepEqual({ state: replaced.state, error: replaced.error, can: replaced.can }, { state: "stopped", error: "Workflow stopped because the extension session was replaced or reloaded.", can: [] });
	const child = map("parallel-workflow-child-complete", { parent: "1fad30c5-2005-432e-b1d6-9a66caebc6d4" });
	assert.deepEqual({ parent: child.parent, key: child.key, label: child.label }, { parent: "1fad30c5-2005-432e-b1d6-9a66caebc6d4", key: "task-1", label: "one" });
});

test("the transcript flag follows the path rule given; a session file elsewhere is not served", () => {
	const st = fixture("single-running-tool");
	st.steps[0].sessionFile = "/etc/passwd";
	assert.equal(runFromStatus(st, ctxFor(st))!.steps[0].transcript, false);
});

test("untrusted strings are cleaned and cut; invalid ids are refused", () => {
	const st = fixture("single-running-tool");
	st.steps[0].label = `\u001b[31mred\u202e${"x".repeat(300)}`;
	st.error = "e".repeat(900);
	st.steps[0].currentToolArgs = "a".repeat(500);
	const r = runFromStatus(st, ctxFor(st, { parent: "bad id!" }))!;
	assert.ok(!/[\u001b\u202e]/.test(r.label));
	assert.equal(r.label.length, 120);
	assert.equal(r.error!.length, 500);
	assert.equal(r.steps[0].tool!.args!.length, 200);
	assert.equal(r.parent, null);
	assert.equal(runFromStatus({ ...st, runId: "../x y" }, ctxFor(st)), undefined);
	const many = { ...st, mode: "chain", steps: Array.from({ length: 20 }, () => st.steps[0]) };
	const chain = runFromStatus(many, ctxFor(st))!;
	assert.equal(chain.steps.length, MAX_STEPS);
	assert.equal(chain.label, "delegate, delegate, delegate, +17 more");
});

test("state and status mapping", () => {
	assert.deepEqual(
		["queued", "running", "complete", "completed", "partial", "failed", "paused", "stopped", "rejected", "weird"].map(mapRunState),
		["queued", "running", "complete", "complete", "partial", "failed", "paused", "stopped", "rejected", "failed"],
	);
	assert.deepEqual(
		["pending", "running", "complete", "completed", "failed", "partial", "paused", "detached", "stopped", "rejected", "?"].map(mapStepStatus),
		["pending", "running", "complete", "complete", "failed", "partial", "paused", "paused", "stopped", "rejected", "failed"],
	);
});

test("attention: pi-subagents' reasons map to §11.2; long-running is not attention; fallbacks without a reason", () => {
	const s = (o: object) => ({ status: "running", activityState: "needs_attention", ...o });
	const cases: Array<[string | undefined, object, string | null]> = [
		["supervisor_request", {}, "supervisor"],
		["idle", {}, "idle"],
		["tool_open_threshold", { currentTool: "bash" }, "tool_open"],
		["tool_failures", {}, "tool_failures"],
		["time_threshold", {}, "limit"],
		["turn_threshold", {}, "limit"],
		["token_threshold", {}, "limit"],
		[undefined, { currentTool: "contact_supervisor" }, "supervisor"],
		["idle", { currentTool: "contact_supervisor" }, "supervisor"],
		[undefined, { currentTool: "bash" }, "tool_open"],
		[undefined, {}, "idle"],
	];
	for (const [reason, extra, want] of cases) assert.equal(stepAttention(s(extra), reason), want, `${reason} ${JSON.stringify(extra)}`);
	assert.equal(stepAttention({ status: "running", activityState: "active_long_running" }, "time_threshold"), null);
	assert.equal(stepAttention({ status: "complete", activityState: "needs_attention" }), null);
});

test("splitModel strips the provider and a thinking suffix", () => {
	assert.deepEqual(splitModel("cliproxy/claude-opus-5-5:xhigh"), { model: "claude-opus-5-5", thinking: "xhigh" });
	assert.deepEqual(splitModel("gpt-x"), { model: "gpt-x", thinking: null });
	assert.deepEqual(splitModel(undefined), { model: null, thinking: null });
});

test("step and aggregate capabilities exclude external, settled, blocked, and non-resumable steps", () => {
	const st = fixture("single-running-tool"), row = st.steps[0];
	st.steps = [row, { ...row, runner: { type: "external-cli" } }, { ...row, status: "complete" }, { ...row, currentTool: "contact_supervisor" }];
	const r = runFromStatus(st, ctxFor(st))!;
	assert.deepEqual(r.steps.map((s) => s.can), [["steer"], [], [], []]);
	assert.deepEqual(r.can, ["steer", "pause", "stop"]);
	st.steps = [st.steps[1]];
	assert.deepEqual(runFromStatus(st, ctxFor(st))!.can, ["stop"]);
	const paused = fixture("single-paused");
	paused.steps.push({ ...paused.steps[0], status: "stopped" });
	assert.deepEqual(runFromStatus(paused, ctxFor(paused))!.steps.map((s) => s.can), [["resume"], []]);
	const lost = map("single-lost-killed", { lost: true });
	assert.deepEqual(lost.steps.map((s) => [s.can, s.transcript]), [[[], false]]);
});

test("foreground progress (recorded `subagent` tool update) → fg run with can []", () => {
	const details = {
		mode: "single",
		results: [],
		progress: [
			{
				index: 0,
				agent: "delegate",
				sessionName: "delegate: fg",
				sessionFile: "/home/u/.pi/agent/sessions/--home-u-work--/s/312443f3/run-0/session.jsonl",
				status: "running",
				task: "[prompt redacted]",
				recentTools: [],
				recentOutput: [],
				toolCount: 1,
				tokens: 4200,
				model: "cliproxy/claude-haiku-4-5-20251001",
				durationMs: 4008,
				lastActivityAt: 1795881694138,
				turnCount: 1,
				window: 4082,
				currentTool: "bash",
				currentToolArgs: "sleep 3",
				currentToolStartedAt: 1795881694134,
			},
		],
	};
	const r = runFromForeground(
		{ id: "312443f3-1778-4359-b288-4c0ed1f25616", args: { agent: "delegate", label: "fg", task: "secret" }, startedAt: 5, details, cwd: "/home/u/work" },
		{ transcript: (f) => typeof f === "string" && f.startsWith("/home/u/.pi/agent/sessions/--home-u-work--/s/") },
	);
	assert.deepEqual({ fg: r.fg, can: r.can, state: r.state, label: r.label, cwd: r.cwd, startedAt: r.startedAt }, { fg: true, can: [], state: "running", label: "fg", cwd: "/home/u/work", startedAt: 5 });
	assert.deepEqual(r.steps[0], {
		i: 0,
		agent: "delegate",
		label: "fg",
		status: "running",
		model: "claude-haiku-4-5-20251001",
		thinking: null,
		attention: null,
		tool: { name: "bash", args: "sleep 3", since: 1795881694134 },
		progress: null,
		turns: 1,
		tools: 1,
		tokens: { total: 4200, window: 4082, limit: null },
		lastActivityAt: 1795881694138,
		can: [],
		transcript: true,
		nested: 0,
	});
	assert.ok(!JSON.stringify(r).includes("secret"), "the task is never sent");
});

const run = (id: string, state: SubRun["state"], at: number, o: Partial<SubRun> = {}): SubRun => ({
	id,
	mode: "single",
	fg: false,
	state,
	label: id,
	parent: null,
	key: null,
	cwd: null,
	startedAt: at,
	endedAt: state === "running" || state === "queued" ? null : at + 1,
	deadlineAt: null,
	error: null,
	can: [],
	steps: [],
	...o,
});

test("order: active first (newest first), then finished by endedAt descending; at most 30; active never dropped for finished", () => {
	const runs = [run("old-done", "complete", 1), run("a1", "running", 5), run("new-done", "failed", 9), run("q", "queued", 7), run("lost", "lost", 3)];
	assert.deepEqual(orderRuns(runs).map((r) => r.id), ["q", "a1", "new-done", "lost", "old-done"]);
	const lots = [...Array.from({ length: 40 }, (_, i) => run(`f${i}`, "complete", 100 + i)), ...Array.from({ length: 5 }, (_, i) => run(`r${i}`, "running", i))];
	const kept = orderRuns(lots);
	assert.equal(kept.length, MAX_RUNS);
	for (let i = 0; i < 5; i++) assert.ok(kept.some((r) => r.id === `r${i}`));
	assert.equal(kept[5].id, "f39");
});

test("fitValue keeps the op under 256 KiB, dropping finished runs and settled requests first", () => {
	const big = "x".repeat(7000);
	const req = (id: string, state: SubRequest["state"], at: number): SubRequest => ({ id, run: "r", i: 0, agent: "a", reason: "need_decision", body: big, at, state, reply: state === "answered" ? big : null });
	const runs = Array.from({ length: 30 }, (_, i) => run(`f${i}`, "complete", i, { error: "e".repeat(500), label: "l".repeat(120) }));
	runs.push(run("live", "running", 99));
	const requests = [...Array.from({ length: 19 }, (_, i) => req(`a${i}`, "answered", i)), req("p", "pending", 0)];
	const v = fitValue({ runs, requests });
	assert.ok(Buffer.byteLength(JSON.stringify({ t: "subs", subs: v })) <= SUBS_MAX_BYTES);
	assert.ok(v.runs.some((r) => r.id === "live"));
	assert.ok(v.requests.some((r) => r.id === "p"), "the pending request stays");
	assert.ok(v.requests.length < 20);
});

test("live fields are what the no-viewer rule ignores; summary and the /rc status line", () => {
	const st = fixture("single-running-tool");
	const a = runFromStatus(st, ctxFor(st))!;
	const b = runFromStatus({ ...st, steps: [{ ...st.steps[0], turnCount: 9, toolCount: 9, lastActivityAt: 1, currentToolArgs: "other" }] }, ctxFor(st))!;
	assert.notDeepEqual(a, b);
	assert.deepEqual(withoutLiveFields({ runs: [a], requests: [] }), withoutLiveFields({ runs: [b], requests: [] }));
	const c = runFromStatus({ ...st, state: "paused", steps: [{ ...st.steps[0], status: "paused" }] }, ctxFor(st))!;
	assert.notDeepEqual(withoutLiveFields({ runs: [a], requests: [] }), withoutLiveFields({ runs: [c], requests: [] }));

	const att = runFromStatus(fixture("single-waiting-supervisor"), ctxFor(fixture("single-waiting-supervisor")))!;
	const wf = run("wf", "running", 1, { mode: "workflow" });
	const pending: SubRequest = { id: "q", run: att.id, i: 0, agent: "a", reason: "need_decision", body: "", at: 0, state: "pending", reply: null };
	const v = { runs: [a, att, wf, run("gone", "lost", 0)], requests: [pending] };
	assert.deepEqual(summarize(v), { running: 2, attention: 3 });
	assert.equal(agentsStatusLine(v), "Agents: 2 running, 3 need attention");
	assert.equal(agentsStatusLine({ runs: [a], requests: [] }), "Agents: 1 running");
	assert.equal(agentsStatusLine({ runs: [], requests: [] }), undefined);
	assert.equal(agentsStatusLine(null), undefined);
});


test("a paused run is protected from newer finished runs at both count and byte limits", () => {
	const paused = run("resumable", "paused", 1, { can: ["resume"] });
	const done = Array.from({ length: 40 }, (_, i) => run(`d${i}`, "complete", i + 2, { error: "x".repeat(16000) }));
	assert.ok(orderRuns([...done, paused]).includes(paused));
	const fitted = fitValue({ runs: [paused, ...done], requests: [] });
	assert.ok(fitted.runs.length < 30 && fitted.runs.includes(paused));
});
