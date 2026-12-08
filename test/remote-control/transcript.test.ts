import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOCK_TEXT_MAX } from "../../lib/remote-control/items.ts";
import { FLUSH_MS, PARTIAL_SET_MS, ToolStates, Transcript } from "../../lib/remote-control/transcript.ts";

function fakeTimers() {
	let now = 1000;
	let tasks: { at: number; fn: () => void; id: number }[] = [];
	let n = 0;
	return {
		timers: {
			now: () => now,
			setTimeout: (fn: () => void, ms: number) => {
				const id = ++n;
				tasks.push({ at: now + ms, fn, id });
				return id;
			},
			clearTimeout: (id: unknown) => {
				tasks = tasks.filter((t) => t.id !== id);
			},
		},
		advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const next = tasks.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
				if (!next) break;
				now = next.at;
				tasks = tasks.filter((t) => t !== next);
				next.fn();
			}
			now = end;
		},
		pending: () => tasks.length,
	};
}

function setup(o: { attached?: boolean; viewers?: boolean; onSend?: (op: any, now: number) => void; userEntry?: (m: any) => any; branch?: () => any[]; resync?: () => void } = {}) {
	const ft = fakeTimers();
	const ops: any[] = [];
	const flags = { attached: o.attached ?? true, viewers: o.viewers ?? true };
	const t = new Transcript({
		send: (op) => {
			ops.push(op);
			o.onSend?.(op, ft.timers.now());
			return true;
		},
		attached: () => flags.attached,
		streaming: () => flags.attached && flags.viewers,
		userEntry: o.userEntry,
		branch: o.branch,
		resync: o.resync,
		timers: ft.timers,
	});
	return { t, ops, ft, flags };
}

const msg = (content: any[]) => ({ role: "assistant", content, model: "m", timestamp: 5 });
const text = (s: string) => ({ type: "text", text: s });
const toolCall = (id: string, args: object) => ({ type: "toolCall", id, name: "bash", arguments: args });
const msgEntry = (id: string, message: object) => ({ type: "message", id, parentId: null, timestamp: "2026-11-28T10:00:00.000Z", message });

test("streaming: add, coalesced deltas every 80 ms, final set; the final set drops pending deltas", () => {
	const { t, ops, ft } = setup();
	t.messageStart(msg([]));
	assert.deepEqual(ops.map((o) => o.t), ["add"]);
	const id = ops[0].item.id;
	assert.match(id, /^l\d+$/);
	t.messageUpdate(msg([text("He")]), { type: "text_delta", contentIndex: 0, delta: "He" });
	t.messageUpdate(msg([text("Hello")]), { type: "text_delta", contentIndex: 0, delta: "llo" });
	ft.advance(FLUSH_MS);
	assert.deepEqual(ops[1], { t: "delta", id, parts: [{ i: 0, t: "text", d: "Hello" }] });
	t.messageUpdate(msg([text("Hello!")]), { type: "text_delta", contentIndex: 0, delta: "!" });
	t.messageEnd({ ...msg([text("Hello!")]), stopReason: "stop", usage: { input: 1, output: 1 } });
	ft.advance(1000);
	assert.deepEqual(ops.slice(2).map((o) => [o.t, o.item?.done]), [["set", true]]);
	assert.equal(ops[2].item.blocks[0].text, "Hello!");
	assert.equal(ft.pending(), 0);
});

test("tool-call sub-events: the whole partial is re-sent at most every 250 ms, not every 80 ms flush", () => {
	const { t, ops, ft } = setup();
	t.messageStart(msg([]));
	ops.length = 0;
	const sets = () => ops.filter((o) => o.t === "set").length;
	for (let i = 0; i < 40; i++) {
		t.messageUpdate(msg([toolCall("c1", { command: "x".repeat(i) })]), { type: "toolcall_delta", contentIndex: 0 });
		ft.advance(25);
	}
	// 1000 ms of tool-call streaming: the first set at 80 ms, then one per 250 ms.
	assert.ok(sets() >= 4 && sets() <= 5, `sets ${sets()}`);
	const at: number[] = [];
	const { t: t2, ops: ops2, ft: ft2 } = setup({ onSend: (op, now) => op.t === "set" && at.push(now) });
	t2.messageStart(msg([]));
	for (let i = 0; i < 40; i++) {
		t2.messageUpdate(msg([toolCall("c1", { command: "y".repeat(i) })]), { type: "toolcall_delta", contentIndex: 0 });
		ft2.advance(25);
	}
	const times = at;
	for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= PARTIAL_SET_MS, `gap ${times[i] - times[i - 1]}`);
	assert.equal(ops2.filter((o) => o.t === "delta").length, 0);
	// The latest arguments are in the last set.
	const last = ops2.filter((o) => o.t === "set").at(-1);
	assert.ok(last.item.blocks[0].args.command.length >= 30);
});

test("text and thinking deltas stop at 512 000 characters per block; the item cuts the text with a marker", () => {
	const { t, ops, ft } = setup();
	t.messageStart(msg([]));
	const big = "a".repeat(BLOCK_TEXT_MAX - 2);
	t.messageUpdate(msg([text(big)]), { type: "text_delta", contentIndex: 0, delta: big });
	t.messageUpdate(msg([text(`${big}bcde`)]), { type: "text_delta", contentIndex: 0, delta: "bcde" });
	t.messageUpdate(msg([text(`${big}bcdefg`)]), { type: "text_delta", contentIndex: 0, delta: "fg" });
	ft.advance(FLUSH_MS);
	const sent = ops.filter((o) => o.t === "delta").flatMap((o) => o.parts).map((p: any) => p.d).join("");
	assert.equal(sent.length, BLOCK_TEXT_MAX);
	assert.ok(sent.endsWith("abc"));
	t.messageEnd(msg([text(`${big}bcdefg`), { type: "thinking", thinking: "t".repeat(BLOCK_TEXT_MAX + 7) }]));
	const final = ops.at(-1).item;
	assert.equal(final.blocks[0].text, `${big}bc\n… [4 characters omitted]`);
	assert.equal(final.blocks[1].text, `${"t".repeat(BLOCK_TEXT_MAX)}\n… [7 characters omitted]`);
});

test("no viewers: nothing streams; the first viewer gets a set of the partial and pending tool output", () => {
	const { t, ops, ft, flags } = setup({ viewers: false });
	t.messageStart(msg([]));
	t.messageUpdate(msg([text("abc")]), { type: "text_delta", contentIndex: 0, delta: "abc" });
	t.toolStart("c0");
	t.toolUpdate("c0", { content: [{ type: "text", text: "partial" }] });
	ft.advance(1000);
	assert.deepEqual(ops.map((o) => o.t), ["add", "tool"]);
	flags.viewers = true;
	t.viewersArrived();
	assert.deepEqual(ops.slice(2).map((o) => o.t), ["set", "tool"]);
	assert.equal(ops[2].item.blocks[0].text, "abc");
	assert.equal(ops[2].item.done, false);
	assert.deepEqual(ops[3], { t: "tool", id: "c0", out: "partial" });
});

test("a snapshot taken mid-stream clears buffered deltas and their timer, so text is never applied twice", () => {
	const { t, ops, ft } = setup();
	t.messageStart(msg([]));
	t.messageUpdate(msg([text("Hel")]), { type: "text_delta", contentIndex: 0, delta: "Hel" });
	const branch = [msgEntry("u1", { role: "user", content: "hi", timestamp: 1 })];
	const snap = t.snapshot(branch);
	assert.equal(ft.pending(), 0, "flush timer cleared");
	assert.deepEqual(snap.items.map((i) => i.id), ["u1", ops[0].item.id]);
	assert.equal((snap.items[1] as any).blocks[0].text, "Hel");
	ft.advance(1000);
	assert.equal(ops.filter((o) => o.t === "delta").length, 0, "the buffered 'Hel' is not sent after the snapshot");
	t.messageUpdate(msg([text("Hello")]), { type: "text_delta", contentIndex: 0, delta: "lo" });
	ft.advance(FLUSH_MS);
	assert.deepEqual(ops.at(-1).parts, [{ i: 0, t: "text", d: "lo" }]);
	assert.ok(t.seen.has("u1"));
});

test("detached: no items, no tool output extraction, no copies of tool arguments", () => {
	const { t, ops, ft } = setup({ attached: false });
	const args = { get command(): string {
		throw new Error("arguments were read while detached");
	} };
	const result = { get content(): any {
		throw new Error("tool output was read while detached");
	} };
	t.messageStart(msg([]));
	t.messageUpdate(msg([toolCall("c1", args)]), { type: "toolcall_delta", contentIndex: 0 });
	t.messageEnd(msg([toolCall("c1", args)]));
	t.toolStart("c1");
	t.toolUpdate("c1", result);
	t.toolEnd("c1", result, false, 12);
	t.messageEnd({ role: "user", content: [{ type: "text", get text(): string {
		throw new Error("user text was read while detached");
	} }] });
	t.scanAppended([msgEntry("b1", { role: "bashExecution", get command(): string {
		throw new Error("bash entry was built while detached");
	} })]);
	ft.advance(1000);
	assert.deepEqual(ops, []);
	assert.equal(ft.pending(), 0);
	assert.ok(t.seen.has("b1"));
});

test("attaching mid-run after detached work: snapshot has the live message, running and finished tool states; entries are not re-sent", () => {
	const { t, ops, flags } = setup({ attached: false });
	// Earlier turn, persisted while detached.
	const branch: any[] = [
		msgEntry("u1", { role: "user", content: "run two tools", timestamp: 1 }),
		msgEntry("a1", { role: "assistant", content: [toolCall("c1", { command: "ls" }), toolCall("c2", { command: "sleep 9" })], timestamp: 2 }),
	];
	t.messageStart(branch[1].message);
	t.messageEnd(branch[1].message);
	t.toolStart("c1");
	t.toolStart("c2");
	t.toolEnd("c1", { content: [{ type: "text", text: "file.txt" }] }, false, 41);
	// The next assistant message is streaming when the session attaches.
	t.messageStart(msg([]));
	t.messageUpdate(msg([text("Thinking about it")]), { type: "text_delta", contentIndex: 0, delta: "Thinking about it" });
	t.scanAppended(branch);
	flags.attached = true;
	const snap = t.snapshot(branch);
	assert.deepEqual(snap.items.map((i) => i.k), ["user", "assistant", "assistant"]);
	const blocks = (snap.items[1] as any).blocks;
	assert.deepEqual(
		blocks.map((b: any) => [b.id, b.status, b.out, b.outLen, b.ms]),
		[
			["c1", "ok", "file.txt", 8, 41],
			["c2", "running", null, null, null],
		],
	);
	const live = snap.items[2] as any;
	assert.equal(live.done, false);
	assert.equal(live.blocks[0].text, "Thinking about it");
	assert.equal(live.id, `l${t.seq}`);
	// Live state goes on correctly from here.
	t.messageUpdate(msg([text("Thinking about it.")]), { type: "text_delta", contentIndex: 0, delta: "." });
	t.toolEnd("c2", { content: [{ type: "text", text: "done" }] }, false, 9000);
	t.messageEnd(msg([text("Thinking about it.")]));
	assert.deepEqual(ops.map((o) => o.t), ["tool", "set"]);
	assert.deepEqual(ops[0], { t: "tool", id: "c2", status: "ok", out: "done", outLen: 4, ms: 9000 });
	assert.equal(ops[1].item.id, live.id);
	assert.equal(ops[1].item.done, true);
	// Entries the snapshot covered are not sent again by the entry scan; new ones are.
	branch.push(msgEntry("b1", { role: "bashExecution", command: "echo hi", output: "hi", exitCode: 0 }));
	assert.equal(t.scanAppended(branch), 1);
	assert.deepEqual(ops.slice(2).map((o) => [o.t, o.item.id]), [["add", "b1"]]);
	assert.equal(t.scanAppended(branch), 0);
});

test("ToolStates converts a result kept while detached only when it is asked for, once", () => {
	let reads = 0;
	const result = { get content() {
		reads++;
		return [{ type: "text", text: "x" }];
	} };
	const s = new ToolStates();
	s.setRaw("c", result, true, 3.4);
	assert.equal(reads, 0);
	assert.deepEqual(s.get("c"), { status: "error", out: "x", outLen: 1, ms: 3 });
	s.get("c");
	assert.equal(reads, 1);
	s.set("c", { status: "running" });
	assert.deepEqual(s.get("c"), { status: "running" });
	s.clear();
	assert.equal(s.get("c"), undefined);
});

test("notes and stop()", () => {
	const { t, ops, ft, flags } = setup();
	t.note("Compaction failed", "boom", 7);
	assert.deepEqual(ops[0], { t: "add", item: { id: "l1", k: "note", ts: 7, sub: "info", title: "Compaction failed", text: "boom" } });
	t.messageStart(msg([]));
	t.messageUpdate(msg([text("a")]), { type: "text_delta", contentIndex: 0, delta: "a" });
	t.toolStart("c");
	t.toolUpdate("c", { content: [{ type: "text", text: "1" }] });
	t.toolUpdate("c", { content: [{ type: "text", text: "12" }] });
	t.stop();
	assert.equal(ft.pending(), 0);
	assert.ok(t.live, "the live message survives a detach");
	flags.attached = false;
	t.note("x", "y");
	assert.equal(ops.filter((o) => o.item?.k === "note").length, 1);
});

test("a live user add waits a tick for its entry id (with alt) and every op meanwhile keeps its place behind it", () => {
	const written = new Map<any, any>();
	const { t, ops, ft } = setup({ userEntry: (m) => written.get(m) });
	const u = { role: "user", content: [{ type: "text", text: "again" }], timestamp: 9 };
	t.messageEnd(u);
	assert.equal(t.send({ t: "state", title: "again" }), true, "queued ops report as sent while attached");
	t.messageStart(msg([]));
	assert.deepEqual(ops, [], "nothing overtakes the held add");
	written.set(u, { id: "ab12cd34", alt: 2 }); // pi writes the entry right after the message_end handlers.
	ft.advance(0);
	assert.deepEqual(ops.map((o) => o.t), ["add", "state", "add"]);
	assert.deepEqual(ops[0].item, { id: "ab12cd34", k: "user", ts: 9, text: "again", images: 0, alt: 2 });
	assert.equal(ops[2].item.k, "assistant");
	assert.ok(!t.seen.has("ab12cd34"), "not the scan's boundary (P1-4); the scan never sends user entries anyway");
	t.send({ t: "state", status: "idle" });
	assert.equal(ops.length, 4, "sent at once when nothing is held");
});

test("a live user add whose entry is not found keeps a local id; a second user message flushes the first; stop() drops the held add", () => {
	const { t, ops, ft, flags } = setup({ userEntry: () => undefined });
	t.messageEnd({ role: "user", content: "one", timestamp: 1 });
	t.messageEnd({ role: "user", content: "two", timestamp: 2 });
	assert.deepEqual(ops.map((o) => o.item.text), ["one"]);
	ft.advance(200);
	assert.deepEqual(ops.map((o) => [o.item.id, o.item.text, "alt" in o.item]), [["l1", "one", false], ["l2", "two", false]]);
	t.messageEnd({ role: "user", content: "three", timestamp: 3 });
	t.stop();
	ft.advance(10);
	assert.equal(ops.length, 2);
	assert.equal(ft.pending(), 0);
	flags.attached = false;
	t.messageEnd({ role: "user", content: "detached", timestamp: 4 });
	assert.equal(t.heldUser, undefined, "nothing is held while detached");
});

test("snapshot: user items carry alt from the given counts; other kinds never", () => {
	const { t, ops } = setup();
	const branch = [
		msgEntry("u1", { role: "user", content: "hi", timestamp: 1 }),
		msgEntry("a1", { role: "assistant", content: [text("yo")], timestamp: 2 }),
		msgEntry("u2", { role: "user", content: "more", timestamp: 3 }),
	];
	t.sendSnapshot(branch, new Map([["u1", 3], ["a1", 1]]));
	assert.deepEqual(ops[0].items.map((i: any) => [i.id, i.alt]), [["u1", 3], ["a1", undefined], ["u2", undefined]]);
	assert.ok(!("alt" in ops[0].items[2]));
});

test("the held user add does not hide an earlier unseen entry: it is sent first, once (P1-4)", () => {
	const note = { type: "custom_message", id: "n1", parentId: "a0", customType: "x", content: "note", display: true, timestamp: "2026-11-28T10:00:00.000Z" };
	const u = { role: "user", content: "next", timestamp: 9 };
	const branch: any[] = [msgEntry("a0", { role: "assistant", content: [text("hi")], timestamp: 1 })];
	const { t, ops, ft } = setup({ branch: () => branch, userEntry: (m) => (branch.some((e) => e.message === m) ? { id: "u1" } : undefined) });
	t.markSeen(branch);
	t.messageEnd(u);
	branch.push(note, { ...msgEntry("u1", u), parentId: "n1" });
	ft.advance(0);
	assert.deepEqual(ops.map((o) => [o.t, o.item.id]), [["add", "n1"], ["add", "u1"]], "in branch order");
	assert.equal(t.scanAppended(branch), 0);
	assert.equal(ops.length, 2, "nothing sent twice");
	// Without a branch to look at, a later scan still finds the note behind the user entry.
	const plain = setup({ userEntry: () => ({ id: "u1" }) });
	plain.t.markSeen([branch[0]]);
	plain.t.messageEnd(u);
	plain.ft.advance(0);
	plain.t.scanAppended(branch);
	assert.deepEqual(plain.ops.map((o) => [o.t, o.item.id]), [["add", "u1"], ["add", "n1"]]);
});

test("the held user add looks again for about 150 ms before a local id; after a fallback a snapshot follows once the entry is seen (P2-1)", () => {
	let found: any;
	const resyncs: number[] = [];
	const { t, ops, ft } = setup({ userEntry: () => found, resync: () => resyncs.push(1) });
	const u = { role: "user", content: "slow", timestamp: 3 };
	t.messageEnd(u);
	ft.advance(0);
	assert.equal(ops.length, 0, "still waiting after the first tick");
	ft.advance(60);
	found = { id: "e1" };
	ft.advance(30);
	assert.deepEqual(ops.map((o) => o.item.id), ["e1"]);
	found = undefined;
	const v = { role: "user", content: "slower", timestamp: 4 };
	t.messageEnd(v);
	ft.advance(149);
	assert.equal(ops.length, 1);
	ft.advance(30);
	assert.equal(ops.length, 2);
	assert.match(ops[1].item.id, /^l\d+$/);
	t.scanAppended([msgEntry("x", { role: "assistant", content: [], timestamp: 1 })]);
	assert.equal(resyncs.length, 0);
	t.scanAppended([msgEntry("e2", v)]);
	assert.equal(resyncs.length, 1, "a fresh snapshot once the entry turns up");
	t.scanAppended([msgEntry("e2", v)]);
	assert.equal(resyncs.length, 1, "once");
});

test("a snapshot asked for while a user add is held is built when it is sent, after the add (P2-1)", () => {
	let entry: any;
	const { t, ops, ft } = setup({ userEntry: () => entry });
	const u = { role: "user", content: "q", timestamp: 3 };
	const branch: any[] = [];
	t.messageEnd(u);
	t.whenSent(() => t.sendSnapshot(branch));
	assert.equal(ops.length, 0);
	branch.push(msgEntry("e1", u));
	entry = { id: "e1" };
	ft.advance(0);
	assert.deepEqual(ops.map((o) => o.t), ["add", "snapshot"]);
	assert.deepEqual(ops[1].items.map((i: any) => i.id), ["e1"], "built after the entry was written");
	t.whenSent(() => ops.push({ t: "now" }));
	assert.equal(ops.at(-1).t, "now", "runs at once when nothing is held");
});
