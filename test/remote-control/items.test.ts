import assert from "node:assert/strict";
import { test } from "node:test";
import {
	assistantItem,
	BLOCK_TEXT_MAX,
	bashItem,
	branchToSnapshot,
	contentText,
	countImages,
	cutBlockText,
	appendedEntryItem,
	firstUserText,
	fitSnapshot,
	tailOutput,
	type ToolFields,
	toolResultFields,
	truncateArgs,
	truncateOutput,
	userItem,
} from "../../lib/remote-control/items.ts";

const usage = { input: 10, output: 5, cacheRead: 100, cacheWrite: 7, totalTokens: 122, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 } };
const msgEntry = (id: string, message: object) => ({ type: "message", id, parentId: null, timestamp: "2026-11-28T10:00:00.000Z", message });

test("truncateOutput keeps 2000 head + 4000 tail with a marker above 6000 characters", () => {
	assert.equal(truncateOutput(""), "");
	const exact = "x".repeat(6000);
	assert.equal(truncateOutput(exact), exact);
	const long = "H".repeat(2000) + "m".repeat(5) + "T".repeat(3999) + "Z";
	assert.equal(long.length, 6005);
	assert.equal(truncateOutput(long), `${"H".repeat(2000)}\n… [5 characters omitted] …\n${"T".repeat(3999)}Z`);
	assert.equal(tailOutput("abc"), "abc");
	assert.equal(tailOutput("a".repeat(10) + "b".repeat(4000)), "b".repeat(4000));
});

test("truncateArgs deep-copies and cuts long strings at any depth", () => {
	const args = { command: "ls", n: 3, nested: { list: ["a".repeat(2000), "b".repeat(2001)], ok: true, none: null }, skip: undefined };
	const out = truncateArgs(args) as any;
	assert.notEqual(out, args);
	assert.notEqual(out.nested, args.nested);
	assert.equal(out.command, "ls");
	assert.equal(out.n, 3);
	assert.equal(out.nested.list[0], "a".repeat(2000));
	assert.equal(out.nested.list[1], `${"b".repeat(1500)}… [501 more characters]`);
	assert.equal(out.nested.ok, true);
	assert.equal(out.nested.none, null);
	assert.ok(!("skip" in out));
});

test("contentText and countImages handle string and block content", () => {
	assert.equal(contentText("hi"), "hi");
	const blocks = [{ type: "text", text: "a" }, { type: "image", data: "xx", mimeType: "image/png" }, { type: "text", text: "b" }];
	assert.equal(contentText(blocks), "a\nb");
	assert.equal(countImages(blocks), 1);
	assert.equal(countImages("hi"), 0);
	assert.equal(contentText(undefined), "");
});

test("user item: text, image count, never image data", () => {
	const item = userItem("e1", { role: "user", timestamp: 5, content: [{ type: "text", text: "look" }, { type: "image", data: "QUJD", mimeType: "image/png" }] });
	assert.deepEqual(item, { id: "e1", k: "user", ts: 5, text: "look", images: 1 });
	assert.ok(!JSON.stringify(item).includes("QUJD"));
});

test("assistant item: blocks index-aligned, streaming vs done fields, tool overlay", () => {
	const msg = {
		role: "assistant",
		model: "claude-opus-5-5",
		timestamp: 9,
		stopReason: "toolUse",
		usage,
		content: [
			{ type: "thinking", thinking: "plan", thinkingSignature: "sig" },
			{ type: "thinking", thinking: "", redacted: true },
			{ type: "text", text: "Running ls." },
			{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
			{ type: "weird" },
		],
	};
	const partial = assistantItem("l2", msg, false);
	assert.deepEqual(partial, {
		id: "l2",
		k: "assistant",
		ts: 9,
		done: false,
		model: "claude-opus-5-5",
		stop: null,
		error: null,
		usage: null,
		blocks: [
			{ t: "think", text: "plan", redacted: false },
			{ t: "think", text: "", redacted: true },
			{ t: "text", text: "Running ls." },
			{ t: "tool", id: "c1", name: "bash", args: { command: "ls" }, status: "pending", out: null, outLen: null, ms: null },
			{ t: "text", text: "" },
		],
	});
	const tools = new Map<string, ToolFields>([["c1", { status: "running", out: "a.t" }]]);
	const done = assistantItem("l2", { ...msg, errorMessage: "boom", stopReason: "error" }, true, tools);
	assert.equal(done.stop, "error");
	assert.equal(done.error, "boom");
	assert.deepEqual(done.usage, { input: 10, output: 5, cacheRead: 100, cacheWrite: 7, cost: 0.0123 });
	assert.deepEqual((done.blocks as any[])[3], { t: "tool", id: "c1", name: "bash", args: { command: "ls" }, status: "running", out: "a.t", outLen: null, ms: null });
});

test("bash item, and appended entries pi announces without message_end (bash runs, custom messages)", () => {
	const bash = { role: "bashExecution", command: "git status", output: "clean", exitCode: 0, cancelled: false, truncated: false, timestamp: 3 };
	assert.deepEqual(bashItem("l1", bash), { id: "l1", k: "bash", ts: 3, command: "git status", output: "clean", exit: 0, cancelled: false });
	assert.equal(bashItem("l1", { ...bash, exitCode: undefined, cancelled: true }).exit, null);
	assert.equal(bashItem("l1", { ...bash, output: "o".repeat(7000) }).output, truncateOutput("o".repeat(7000)));
	assert.deepEqual(appendedEntryItem(msgEntry("e1", bash)), { id: "e1", k: "bash", ts: 3, command: "git status", output: "clean", exit: 0, cancelled: false });
	const cm = { type: "custom_message", id: "e2", parentId: null, timestamp: "2026-11-28T10:00:00.000Z", customType: "hermes-memory", content: "ctx", display: true };
	assert.deepEqual(appendedEntryItem(cm), { id: "e2", k: "note", ts: Date.parse(cm.timestamp), sub: "custom", title: "hermes-memory", text: "ctx" });
	assert.equal(appendedEntryItem({ ...cm, display: false }), undefined);
	// A message's own headline (shells' shell-event) is the title; a blank or non-string one falls back to the type.
	const shell = { ...cm, customType: "shell-event", details: { title: "suites (s2)\u0007 exited (0) after 9s" } };
	assert.equal(appendedEntryItem(shell)!.title, "suites (s2)  exited (0) after 9s");
	assert.equal(appendedEntryItem({ ...shell, details: { title: " \n " } })!.title, "shell-event");
	assert.equal(appendedEntryItem({ ...shell, details: { title: 7 } })!.title, "shell-event");
	assert.equal(appendedEntryItem({ ...shell, details: { title: "t".repeat(300) } })!.title.length, 200);
	assert.equal(appendedEntryItem(msgEntry("e3", { role: "custom", customType: "x", content: "c", display: true, timestamp: 4 }))!.k, "note");
	for (const role of ["user", "assistant", "toolResult", "system"]) assert.equal(appendedEntryItem(msgEntry("e4", { role, content: [], timestamp: 1 })), undefined, role);
	assert.equal(appendedEntryItem({ type: "custom", id: "e5", customType: "rc", data: {} }), undefined);
});

test("toolResultFields: status, truncated out, outLen, ms", () => {
	const text = "y".repeat(7000);
	assert.deepEqual(toolResultFields({ content: [{ type: "text", text }], isError: false, durationMs: 41.6 }), {
		status: "ok",
		out: truncateOutput(text),
		outLen: 7000,
		ms: 42,
	});
	assert.deepEqual(toolResultFields({ content: [{ type: "text", text: "no" }] }, true, 3), { status: "error", out: "no", outLen: 2, ms: 3 });
	assert.deepEqual(toolResultFields({ content: [{ type: "image", data: "x", mimeType: "image/png" }], isError: false }), { status: "ok", out: "", outLen: 0, ms: null });
});

test("branchToSnapshot: every entry kind, tool results attached to their tool blocks", () => {
	const entries = [
		msgEntry("s0", { role: "system", content: "", sections: { preamble: "You are" }, timestamp: 1 }),
		msgEntry("u1", { role: "user", content: "list files", timestamp: 2 }),
		msgEntry("a1", {
			role: "assistant",
			model: "m",
			stopReason: "toolUse",
			usage,
			timestamp: 3,
			content: [
				{ type: "text", text: "Running." },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
				{ type: "toolCall", id: "c2", name: "read", arguments: { path: "a" } },
			],
		}),
		msgEntry("r1", { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false, durationMs: 9, timestamp: 4 }),
		msgEntry("r2", { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "ENOENT" }], isError: true, timestamp: 4 }),
		msgEntry("b1", { role: "bashExecution", command: "pwd", output: "/x", exitCode: 0, cancelled: false, truncated: false, timestamp: 5 }),
		msgEntry("cm", { role: "custom", customType: "inj", content: "shown", display: true, timestamp: 6 }),
		msgEntry("ch", { role: "custom", customType: "inj", content: "hidden", display: false, timestamp: 6 }),
		{ type: "custom_message", id: "x1", parentId: null, timestamp: "2026-11-28T10:00:00.000Z", customType: "hermes-memory", content: [{ type: "text", text: "mem" }], display: true },
		{ type: "custom_message", id: "x2", parentId: null, timestamp: "2026-11-28T10:00:00.000Z", customType: "h", content: "no", display: false },
		{ type: "custom", id: "rc1", parentId: null, timestamp: "2026-11-28T10:00:00.000Z", customType: "rc", data: { enabled: true } },
		{ type: "model_change", id: "mc", parentId: null, timestamp: "2026-11-28T10:00:00.000Z", provider: "p", modelId: "m" },
		{ type: "compaction", id: "k1", parentId: null, timestamp: "2026-11-28T10:00:01.000Z", summary: "sum", firstKeptEntryId: "u1", tokensBefore: 9 },
		{ type: "branch_summary", id: "bs", parentId: null, timestamp: "2026-11-28T10:00:02.000Z", fromId: "a1", summary: "other path" },
		{ type: "session_info", id: "si", parentId: null, timestamp: "2026-11-28T10:00:00.000Z", name: "n" },
	];
	const { items, truncated } = branchToSnapshot(entries);
	assert.equal(truncated, 0);
	assert.deepEqual(items.map((i) => i.id), ["u1", "a1", "b1", "cm", "x1", "k1", "bs"]);
	const blocks = items[1].blocks as any[];
	assert.deepEqual(blocks[1], { t: "tool", id: "c1", name: "bash", args: { command: "ls" }, status: "ok", out: "a.txt", outLen: 5, ms: 9 });
	assert.deepEqual(blocks[2], { t: "tool", id: "c2", name: "read", args: { path: "a" }, status: "error", out: "ENOENT", outLen: 6, ms: null });
	assert.equal(items[1].done, true);
	assert.deepEqual(items[4], { id: "x1", k: "note", ts: Date.parse("2026-11-28T10:00:00.000Z"), sub: "custom", title: "hermes-memory", text: "mem" });
	assert.deepEqual(items[5], { id: "k1", k: "note", ts: Date.parse("2026-11-28T10:00:01.000Z"), sub: "compaction", title: "Context compacted", text: "sum" });
	assert.equal(items[6].sub, "branch");
	assert.equal(items[6].text, "other path");
});

test("branchToSnapshot: live running tool fields overlay pending blocks only", () => {
	const entries = [
		msgEntry("a1", {
			role: "assistant",
			stopReason: "toolUse",
			usage,
			timestamp: 3,
			content: [
				{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
				{ type: "toolCall", id: "c2", name: "bash", arguments: {} },
			],
		}),
		msgEntry("r1", { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "done" }], isError: false, timestamp: 4 }),
	];
	const live = new Map<string, ToolFields>([
		["c1", { status: "running", out: "stale" }],
		["c2", { status: "running", out: "partial" }],
	]);
	const blocks = branchToSnapshot(entries, live).items[0].blocks as any[];
	assert.equal(blocks[0].status, "ok");
	assert.equal(blocks[0].out, "done");
	assert.equal(blocks[1].status, "running");
	assert.equal(blocks[1].out, "partial");
});

test("branchToSnapshot keeps the newest 400 items and counts the rest", () => {
	const entries = Array.from({ length: 405 }, (_, i) => msgEntry(`u${i}`, { role: "user", content: `m${i}`, timestamp: i }));
	const { items, truncated } = branchToSnapshot(entries);
	assert.equal(items.length, 400);
	assert.equal(truncated, 5);
	assert.equal(items[0].id, "u5");
	assert.equal(items.at(-1)!.id, "u404");
	assert.equal(branchToSnapshot(entries, undefined, 399).truncated, 6);
});

test("fitSnapshot drops the oldest items until the frame fits", () => {
	const items = Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, k: "user", ts: i, text: "z".repeat(1000), images: 0 }));
	const fitted = fitSnapshot({ items, truncated: 3 }, 10_000);
	assert.ok(Buffer.byteLength(JSON.stringify({ t: "snapshot", ...fitted })) <= 10_000);
	assert.equal(fitted.truncated, 3 + 20 - fitted.items.length);
	assert.equal(fitted.items.at(-1)!.id, "u19");
	assert.deepEqual(fitSnapshot({ items, truncated: 0 }), { items, truncated: 0 });
});

test("fitSnapshot serialises each item once, whatever it drops, and keeps the frame within the limit", () => {
	let calls = 0;
	const items = Array.from({ length: 200 }, (_, i) => ({ id: `u${i}`, k: "user", ts: i, text: "z".repeat(1000 + (i % 7) * 100), images: 0 }));
	const counted = items.map((it) => ({ ...it, toJSON() {
		calls++;
		return it;
	} }));
	for (const max of [1_000_000, 50_000, 3000, 500, 10]) {
		calls = 0;
		const fitted = fitSnapshot({ items: counted as any, truncated: 7 }, max);
		assert.equal(calls, 200, `one serialisation per item (max ${max})`);
		const frame = Buffer.byteLength(JSON.stringify({ t: "snapshot", items: fitted.items.map((i: any) => i.toJSON()), truncated: fitted.truncated }));
		assert.ok(frame <= max || fitted.items.length === 0, `frame ${frame} > ${max}`);
		assert.equal(fitted.truncated, 7 + 200 - fitted.items.length);
		if (fitted.items.length) assert.equal(fitted.items.at(-1)!.id, "u199");
		// Dropping one item less would not have fit (it drops no more than needed).
		if (fitted.items.length < 200) {
			const one = [counted[200 - fitted.items.length - 1], ...fitted.items].map((i: any) => i.toJSON());
			assert.ok(Buffer.byteLength(JSON.stringify({ t: "snapshot", items: one, truncated: fitted.truncated - 1 })) > max - 20);
		}
	}
});

test("cutBlockText: text and thinking blocks over 512 000 characters are cut with a marker", () => {
	const exact = "x".repeat(BLOCK_TEXT_MAX);
	assert.equal(cutBlockText(exact), exact);
	assert.equal(cutBlockText(`${exact}abc`), `${exact}\n… [3 characters omitted]`);
	const item = assistantItem("a", { content: [{ type: "text", text: `${exact}yy` }, { type: "thinking", thinking: `${exact}z` }] }, true);
	assert.equal((item.blocks as any)[0].text, `${exact}\n… [2 characters omitted]`);
	assert.equal((item.blocks as any)[1].text, `${exact}\n… [1 characters omitted]`);
});

test("firstUserText finds the first user message on the branch", () => {
	assert.equal(firstUserText([]), undefined);
	assert.equal(
		firstUserText([msgEntry("a", { role: "assistant", content: [] }), msgEntry("u", { role: "user", content: [{ type: "text", text: "first" }] }), msgEntry("v", { role: "user", content: "second" })]),
		"first",
	);
});
