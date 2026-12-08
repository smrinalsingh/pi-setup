import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanBody, MAX_RECORDED_RUNS, SessionRecords } from "../../lib/remote-control/subagent-records.ts";

const RUN = "acac658e-26f7-465c-9f86-76b418ce81bd";
const REQ = "4947cbfd-168f-4517-8451-df00f66bed26";

// Shapes recorded from pi-subagents 0.90.0 in a sandbox session.
const launchResult = (id: string, eid = `t-${id}`) => ({
	type: "message",
	id: eid,
	message: { role: "toolResult", toolName: "subagent", toolCallId: "toolu_1", content: [], details: { mode: "single", runId: id, asyncId: id, results: [] } },
});
const requestMsg = (eid: string, ts = 1000, extra: object = {}) => ({
	type: "custom_message",
	id: eid,
	customType: "subagent_supervisor_request",
	display: true,
	content: "Subagent needs a supervisor decision.",
	timestamp: new Date(ts).toISOString(),
	details: {
		id: REQ,
		requestId: REQ,
		reason: "need_decision",
		expectsReply: true,
		runId: RUN,
		agent: "delegate",
		childIndex: 0,
		childTarget: `subagent-delegate-${RUN}-1`,
		requestBody: "Pick A or B?",
		replyHint: "…",
		...extra,
	},
});
const replyEntry = (eid: string, message = "B") => ({
	type: "custom",
	id: eid,
	customType: "subagent_supervisor_reply",
	data: { requestId: REQ, reason: "need_decision", runId: RUN, agent: "delegate", childIndex: 0, message, createdAt: 2000 },
});
const notify = (eid: string) => ({
	type: "message",
	id: eid,
	message: {
		role: "custom",
		customType: "subagent-notify",
		display: false,
		timestamp: 3,
		details: { runs: [{ agent: "workflow", status: "completed", runId: "wf-1", childRuns: [{ runId: "child-1", status: "completed" }, { runId: "bad id" }] }] },
	},
});

test("runs named by subagent tool results and completion notices, in order, once each; invalid ids skipped", () => {
	const r = new SessionRecords();
	r.scan([{ type: "session", id: "h" }, launchResult("run-a"), notify("n1"), launchResult("run-a", "t2")]);
	assert.deepEqual(r.runs, ["run-a", "wf-1", "child-1"]);
});

test("a request is pending, then answered with the reply pi-subagents journaled", () => {
	const r = new SessionRecords();
	const branch: any[] = [launchResult(RUN), requestMsg("m1", 1000)];
	r.scan(branch);
	const running = () => "running" as const;
	assert.deepEqual(r.requestList(running), [
		{ id: REQ, run: RUN, i: 0, agent: "delegate", reason: "need_decision", body: "Pick A or B?", at: 1000, state: "pending", reply: null },
	]);
	branch.push(replyEntry("e1", "B"));
	r.scan(branch);
	assert.deepEqual(r.requestList(running).map((q) => [q.state, q.reply]), [["answered", "B"]]);
});

test("only owned runs have requests: no clock deadline; run end and explicit unanswered/blocked entries expire them", () => {
	for (const customType of ["subagent-supervisor-unanswered", "subagent-supervisor-blocked"]) {
		const r = new SessionRecords();
		const branch = [requestMsg("m1", 1)];
		r.scan(branch);
		assert.deepEqual(r.requestList(() => undefined), []);
		assert.equal(r.requestList(() => "running")[0].state, "pending");
		assert.equal(r.requestList(() => "lost")[0].state, "expired");
		assert.equal(r.requestList(() => "complete")[0].state, "expired");
		r.scan([...branch, { type: "custom_message", id: "m2", customType, details: { requestIds: [REQ] } }]);
		assert.equal(r.requestList(() => "running")[0].state, "expired");
	}
});

test("structured interview includes questions without a message; depth and total text bounded", () => {
	const r = new SessionRecords();
	r.scan([requestMsg("m", 1, { reason: "interview_request", requestBody: "", interview: { questions: [{ text: "Which colour?", choices: ["blue", "red"] }], deep: [[[[[["too deep"]]]]]], long: "x".repeat(20000) } })]);
	const [{ body }] = r.requestList(() => "running");
	assert.match(body, /Which colour\?/); assert.match(body, /blue/); assert.doesNotMatch(body, /too deep/); assert.ok(body.length <= 8000);
});

test("requests also come as role-custom message entries; progress updates and bad ids are ignored", () => {
	const r = new SessionRecords();
	const asMessage = { type: "message", id: "m2", message: { role: "custom", customType: "subagent_supervisor_request", timestamp: 7, details: requestMsg("x").details } };
	r.scan([asMessage, requestMsg("m3", 1, { requestId: "other", id: "other", expectsReply: false }), requestMsg("m4", 1, { requestId: "bad id", id: "bad id" })]);
	assert.deepEqual([...r.requests.keys()], [REQ]);
	assert.equal(r.requestList(() => "running")[0].at, 7);
	const interview = new SessionRecords();
	interview.scan([requestMsg("m5", 1, { reason: "interview_request" })]);
	assert.equal(interview.requestList(() => "running")[0].reason, "interview_request");
});

test("scan is incremental, and starts over when the branch no longer holds the last entry seen", () => {
	const r = new SessionRecords();
	const branch: any[] = [launchResult("run-a")];
	r.scan(branch);
	branch.push(launchResult("run-b"));
	r.scan(branch);
	assert.deepEqual(r.runs, ["run-a", "run-b"]);
	r.scan([launchResult("run-c")]);
	assert.deepEqual(r.runs, ["run-c"]);
});

test("the remembered run list is bounded, newest kept", () => {
	const r = new SessionRecords();
	r.scan(Array.from({ length: MAX_RECORDED_RUNS + 5 }, (_, i) => launchResult(`run-${i}`)));
	assert.equal(r.runs.length, MAX_RECORDED_RUNS);
	assert.equal(r.runs[0], "run-5");
});

test("cleanBody keeps line breaks and tabs, drops other control and format characters, cuts to 8000", () => {
	assert.equal(cleanBody("a\nb\tc\u0007d\u202ee"), "a\nb\tcde");
	assert.equal(cleanBody("x".repeat(9000)).length, 8000);
	assert.equal(cleanBody(5), "");
});
