import assert from "node:assert/strict";
import { test } from "node:test";
import { COMPACTION_IN_PROGRESS, waitForQuietCompaction, decideRemotePrompt, type RemotePromptInput } from "../../lib/remote-control/remote-prompt.ts";
import { RUNS_WHILE_BUSY } from "../../lib/remote-control/slash.ts";

const commands = [
	{ name: "review", source: "prompt" },
	{ name: "skill:pdf", source: "skill" },
	{ name: "pi-setup", source: "extension" },
	{ name: "rc", source: "extension" },
];
const decide = (cmd: RemotePromptInput["cmd"], over: Partial<RemotePromptInput> = {}) =>
	decideRemotePrompt({ cmd, idle: true, compacting: false, hasModel: true, commands, ...over });

test("idle: plain text is sent with expandPromptTemplates and no deliverAs", () => {
	assert.deepEqual(decide({ text: "hello" }), { kind: "send", content: "hello", options: { expandPromptTemplates: true } });
});

test("busy: deliverAs is the mode, steer by default and for anything unknown", () => {
	const busy = { idle: false };
	assert.deepEqual(decide({ text: "a" }, busy), { kind: "send", content: "a", options: { expandPromptTemplates: true, deliverAs: "steer" } });
	assert.equal((decide({ text: "a", mode: "followUp" }, busy) as any).options.deliverAs, "followUp");
	assert.equal((decide({ text: "a", mode: "steer" }, busy) as any).options.deliverAs, "steer");
	assert.equal((decide({ text: "a", mode: "bogus" }, busy) as any).options.deliverAs, "steer");
});

test("images: valid ones become image blocks after the text, malformed ones are dropped, image-only is allowed", () => {
	const d = decide({ text: "look", images: [{ data: "QUJD", mimeType: "image/png" }, { data: 1, mimeType: "x" }, null, "x"] });
	assert.deepEqual(d, {
		kind: "send",
		content: [{ type: "text", text: "look" }, { type: "image", data: "QUJD", mimeType: "image/png" }],
		options: { expandPromptTemplates: true },
	});
	assert.equal(decide({ text: "", images: [{ data: "QUJD", mimeType: "image/png" }] }).kind, "send");
	assert.equal((decide({ text: "/rc status", images: [{ data: "QUJD", mimeType: "image/png" }] }) as any).error, "/rc only works in the terminal");
});

test("empty prompts, a running compaction and a missing model are errors", () => {
	assert.deepEqual(decide({ text: "  " }), { kind: "error", error: "empty prompt" });
	assert.deepEqual(decide({}), { kind: "error", error: "empty prompt" });
	assert.deepEqual(decide({ text: 5 }), { kind: "error", error: "empty prompt" });
	assert.deepEqual(decide({ text: "hi" }, { compacting: true }), { kind: "error", error: "compaction in progress, try again when it finishes" });
	assert.deepEqual(decide({ text: "hi" }, { hasModel: false }), { kind: "error", error: "no model selected in this session" });
	assert.deepEqual(decide({ text: "/review x" }, { hasModel: false }), { kind: "error", error: "no model selected in this session" });
});

test("extension commands run without a model and during compaction, as pi dispatches them first", () => {
	assert.equal(decide({ text: "/pi-setup" }, { hasModel: false }).kind, "send");
	assert.equal(decide({ text: "/pi-setup" }, { compacting: true }).kind, "send");
});

test("/compact, /name and terminal-only commands, idle or busy", () => {
	for (const idle of [true, false]) {
		assert.deepEqual(decide({ text: "/compact keep tests" }, { idle }), { kind: "compact", instructions: "keep tests" });
		assert.deepEqual(decide({ text: "/name X" }, { idle }), { kind: "rename", name: "X" });
		assert.deepEqual(decide({ text: "/model" }, { idle }), { kind: "error", error: "/model only works in the terminal" });
		for (const t of ["/rc status", "/rc pair http://evil:1 ABCD-EFGH", "/rc auto on", "/RC  auto on"]) {
			assert.deepEqual(decide({ text: t }, { idle }), { kind: "error", error: "/rc only works in the terminal" }, t);
		}
	}
});

test("busy known commands follow RUNS_WHILE_BUSY per source; idle ones are always sent; unknown /text is plain text", () => {
	const cases: [string, string][] = [
		["/review src", "prompt"],
		["/skill:pdf a.pdf", "skill"],
		["/pi-setup", "extension"],
	];
	for (const [text, source] of cases) {
		assert.equal(decide({ text }).kind, "send", text);
		const busy = decide({ text, mode: "followUp" }, { idle: false });
		const name = text.slice(1).split(" ")[0];
		if (RUNS_WHILE_BUSY[source]) assert.deepEqual(busy, { kind: "send", content: text, options: { expandPromptTemplates: true, deliverAs: "followUp" } }, text);
		else assert.deepEqual(busy, { kind: "error", error: `/${name} can run once pi is idle` }, text);
	}
	assert.equal(decide({ text: "/unknown thing" }, { idle: false }).kind, "send");
	assert.equal(decide({ text: "/review\tsrc" }, { idle: false }).kind, "send", "pi would not find a command here either");
});

test("a source that does not run while busy is refused with the contract's message", () => {
	const saved = { ...RUNS_WHILE_BUSY };
	try {
		RUNS_WHILE_BUSY.prompt = false;
		assert.deepEqual(decide({ text: "/review src" }, { idle: false }), { kind: "error", error: "/review can run once pi is idle" });
		assert.equal(decide({ text: "/review src" }, { idle: true }).kind, "send");
	} finally {
		Object.assign(RUNS_WHILE_BUSY, saved);
	}
});

test("a quiet compaction receives the owner signal synchronously before the prompt waits", async () => {
	const order: string[] = [];
	const { promise, resolve } = Promise.withResolvers<"ended">();
	const pending = waitForQuietCompaction(promise, () => order.push("cancel")).then(() => order.push("send"));
	assert.deepEqual(order, ["cancel"]);
	resolve("ended");
	await pending;
	assert.deepEqual(order, ["cancel", "send"]);
});

test("a quiet compaction that does not finish within the wait returns the usual refusal", async () => {
	let signals = 0;
	await assert.rejects(waitForQuietCompaction(new Promise(() => {}), () => { signals++; }, 5), {
		message: COMPACTION_IN_PROGRESS,
	});
	assert.equal(signals, 1);
});

test("releasing the quiet marker on shutdown does not admit a waiting prompt", async () => {
	await assert.rejects(waitForQuietCompaction(Promise.resolve("closed"), () => {}), /session is closing/);
});
