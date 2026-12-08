import assert from "node:assert/strict";
import { test } from "node:test";
import { appendedEntryItem, branchToSnapshot } from "../../lib/remote-control/items.ts";
import { agentNoteFields, subagentToolRunId, validSubagentId } from "../../lib/remote-control/subagent-links.ts";
import { Transcript } from "../../lib/remote-control/transcript.ts";

const RUN = "acac658e-26f7-465c-9f86-76b418ce81bd";

test("the hub's id pattern", () => {
	for (const ok of [RUN, "toolu_01GW", "a.b:c-d_e", "x".repeat(128)]) assert.equal(validSubagentId(ok), true, ok);
	for (const bad of ["", "x".repeat(129), "a b", "a/b", "ü", 5, null]) assert.equal(validSubagentId(bad), false, String(bad));
});

test("pi-subagents' message headlines and run ids (as its terminal renders them)", () => {
	const cases: Array<[string, unknown, { title: string; run?: string }]> = [
		["subagent_supervisor_request", { agent: "delegate", reason: "need_decision", runId: RUN }, { title: "delegate needs a decision", run: RUN }],
		["subagent_supervisor_request", { agent: "w", reason: "interview_request", runId: RUN }, { title: "w asks for structured answers", run: RUN }],
		["subagent_supervisor_request", {}, { title: "supervisor request" }],
		["subagent-notify", { runs: [{ agent: "delegate", status: "completed", runId: RUN }] }, { title: "delegate completed", run: RUN }],
		["subagent-notify", { runs: [{ agent: "a", status: "completed", runId: "r1" }, { agent: "b", status: "completed", runId: "r2" }] }, { title: "2 background runs completed" }],
		["subagent-notify", { runs: [{ agent: "a", status: "failed" }, { agent: "b", status: "completed" }] }, { title: "2 background runs finished · 1 failed" }],
		["subagent-notify", undefined, { title: "background run finished" }],
		["subagent_control_notice", { event: { agent: "worker", type: "needs_attention", runId: RUN } }, { title: "worker needs attention", run: RUN }],
		["subagent_control_notice", { event: { agent: "worker", type: "active_long_running", runId: RUN } }, { title: "worker active long running", run: RUN }],
		["subagent-incremental-child-notify", { childKey: "lane", outcome: "failed" }, { title: "workflow child lane failed" }],
		["subagent_steering_notice", { runId: RUN, state: "failed" }, { title: `steering for run ${RUN} failed`, run: RUN }],
		["subagent-supervisor-unanswered", { requestIds: ["a"] }, { title: "1 supervisor request unanswered" }],
		["subagent-supervisor-blocked", { requestIds: ["a", "b"] }, { title: "2 supervisor requests blocked" }],
		["subagent_supervisor_request", { agent: "d", runId: "bad id!" }, { title: "d needs a decision" }],
	];
	for (const [type, details, want] of cases) assert.deepEqual(agentNoteFields(type, details), want, `${type} ${JSON.stringify(details)}`);
	assert.equal(agentNoteFields("my-extension", {}), undefined);
	assert.equal(agentNoteFields("toString", {}), undefined);
	assert.equal(agentNoteFields("subagent_control_notice", { event: { agent: "a\u001b[2Jb", type: "needs_attention" } })!.title, "a [2Jb needs attention");
});

test("shown pi-subagents messages become sub:'agent' notes with run; other custom messages stay sub:'custom'", () => {
	const msg = (customType: string, details: unknown) => ({ type: "custom_message", id: "c1", customType, display: true, content: "Body", details, timestamp: "2026-11-28T00:00:00Z" });
	assert.deepEqual(appendedEntryItem(msg("subagent_supervisor_request", { agent: "delegate", runId: RUN })), {
		id: "c1",
		k: "note",
		ts: Date.parse("2026-11-28T00:00:00Z"),
		sub: "agent",
		title: "delegate needs a decision",
		text: "Body",
		run: RUN,
	});
	const other = appendedEntryItem(msg("my-ext", {}))!;
	assert.deepEqual({ sub: other.sub, title: other.title, run: other.run }, { sub: "custom", title: "my-ext", run: undefined });
	const snap = branchToSnapshot([{ type: "message", id: "m1", message: { role: "custom", display: true, customType: "subagent-notify", content: "done", details: { runs: [{ agent: "d", status: "stopped", runId: RUN }] } } }]);
	assert.deepEqual({ sub: snap.items[0].sub, title: snap.items[0].title, run: snap.items[0].run }, { sub: "agent", title: "d stopped", run: RUN });
});

test("snapshot: a subagent tool block carries the run its result returned; other tools never do", () => {
	const entries = [
		{
			type: "message",
			id: "a1",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "t1", name: "subagent", arguments: { agent: "delegate", async: true } },
					{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "ls" } },
				],
			},
		},
		{ type: "message", id: "r1", message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "Async: delegate" }], details: { mode: "single", runId: RUN, asyncId: RUN } } },
		{ type: "message", id: "r2", message: { role: "toolResult", toolCallId: "t2", content: [{ type: "text", text: "x" }], details: { runId: RUN } } },
	];
	const blocks = branchToSnapshot(entries).items[0].blocks as any[];
	assert.equal(blocks[0].run, RUN);
	assert.equal(blocks[1].run, undefined);
	assert.equal(subagentToolRunId("subagent", { runId: "bad id" }), undefined);
});

test("live: the tool op carries run once the subagent call names it (progress or result), also after a detached result", () => {
	const ops: any[] = [];
	let attached = true;
	const t = new Transcript({ send: (op) => { ops.push(op); return true; }, attached: () => attached, streaming: () => true });
	t.toolStart("t1");
	t.toolUpdate("t1", { content: [], details: { mode: "single", runId: RUN, progress: [] } }, "subagent");
	t.toolUpdate("t1", { content: [], details: { mode: "single", runId: RUN, progress: [] } }, "subagent");
	assert.deepEqual(ops.filter((o) => o.run), [{ t: "tool", id: "t1", run: RUN }], "sent once");
	t.toolEnd("t1", { content: [{ type: "text", text: "ok" }], details: { runId: RUN } }, false, 5, "subagent");
	assert.equal(ops.at(-1).run, RUN);
	t.toolStart("t2");
	t.toolEnd("t2", { content: [], details: { runId: RUN } }, false, 5, "bash");
	assert.equal(ops.at(-1).run, undefined);
	attached = false;
	t.toolStart("t3");
	t.toolEnd("t3", { content: [], details: { asyncId: RUN } }, false, 5, "subagent");
	assert.equal(t.tools.get("t3")!.run, RUN);
});
