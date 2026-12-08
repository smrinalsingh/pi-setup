import assert from "node:assert/strict";
import { test } from "node:test";
import type { BoundedRead } from "../../lib/remote-control/subagent-files.ts";
import { branchOf, ChildTranscript, type ChildFileReader, MAX_ENTRIES, READ_CHUNK_BYTES, TRANSCRIPT_BYTES, SUB_GET_MAX_BYTES, SUB_GET_TAIL_ITEMS } from "../../lib/remote-control/subagent-transcript.ts";

/** An in-memory child session file. */
function file() {
	const f = { text: "", key: "1:1" };
	const read: ChildFileReader = async (from, max): Promise<BoundedRead> => {
		const buf = Buffer.from(f.text);
		const start = from < 0 ? Math.max(0, buf.length + from) : Math.min(from, buf.length);
		return { buf: buf.subarray(start, start + max), size: buf.length, key: f.key, from: start };
	};
	let n = 0;
	let parent: string | null = null;
	const append = (e: object, raw?: string) => {
		const id = `e${++n}`;
		f.text += raw ?? `${JSON.stringify({ id, parentId: parent, timestamp: "2026-11-28T00:00:00Z", ...e })}\n`;
		parent = id;
		return id;
	};
	const user = (text: string) => append({ type: "message", message: { role: "user", content: text, timestamp: n } });
	const assistant = (content: object[]) => append({ type: "message", message: { role: "assistant", content, stopReason: "stop", timestamp: n } });
	const result = (toolCallId: string, text: string) => append({ type: "message", message: { role: "toolResult", toolCallId, content: [{ type: "text", text }] } });
	return { f, read, append, user, assistant, result };
}

let epochs = 0;
const transcript = () => new ChildTranscript(() => `ep${++epochs}`);

test("cursor null: the newest items as §5.2 items (the snapshot conversion), with a cursor", async () => {
	const c = file();
	c.append({ type: "session", version: 3 }, `${JSON.stringify({ type: "session", version: 3, id: "hdr" })}\n`);
	c.user("Run sleep 6");
	c.assistant([{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "sleep 6" } }]);
	c.result("call_1", "(no output)");
	c.assistant([{ type: "text", text: "done" }]);
	const t = transcript();
	assert.equal(await t.update(c.read), true);
	const r = t.page(null);
	assert.deepEqual(r.items.map((i) => i.k), ["user", "assistant", "assistant"]);
	assert.equal((r.items[1].blocks as any[])[0].status, "ok", "tool results fill their block");
	assert.deepEqual({ reset: r.reset, truncated: r.truncated, cursor: r.cursor }, { reset: false, truncated: 0, cursor: t.cursor() });
});

test("a cursor returns only items added or changed since; a running tool block returns once its result lands", async () => {
	const c = file();
	c.user("go");
	const call = c.assistant([{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "sleep 6" } }]);
	const t = transcript();
	await t.update(c.read);
	const first = t.page(null);
	assert.equal(first.items.length, 2);
	await t.update(c.read);
	assert.deepEqual(t.page(first.cursor), { items: [], cursor: first.cursor, reset: false, truncated: 0 });
	c.result("call_1", "ok");
	c.assistant([{ type: "text", text: "done" }]);
	await t.update(c.read);
	const next = t.page(first.cursor);
	assert.deepEqual(next.items.map((i) => i.id), [call, "e4"]);
	assert.equal((next.items[0].blocks as any[])[0].status, "ok");
	assert.notEqual(next.cursor, first.cursor);
	assert.deepEqual(t.page(next.cursor).items, []);
});

test("a partly written last line waits for its newline", async () => {
	const c = file();
	c.user("a");
	c.f.text += '{"type":"message","id":"half"';
	const t = transcript();
	await t.update(c.read);
	assert.equal(t.page(null).items.length, 1);
	c.f.text += ',"parentId":"e1","message":{"role":"user","content":"b"}}\n';
	await t.update(c.read);
	assert.deepEqual(t.page(null).items.map((i) => i.text), ["a", "b"]);
});

test("null cursor keeps the newest 150 and reports the rest as truncated; an unknown cursor resets", async () => {
	const c = file();
	for (let i = 0; i < 160; i++) c.user(`m${i}`);
	const t = transcript();
	await t.update(c.read);
	const r = t.page(null);
	assert.equal(r.items.length, SUB_GET_TAIL_ITEMS);
	assert.equal(r.truncated, 10);
	assert.equal(r.items[0].text, "m10");
	const stale = t.page("zz.3");
	assert.deepEqual({ reset: stale.reset, n: stale.items.length }, { reset: true, n: SUB_GET_TAIL_ITEMS });
	assert.equal(t.page(`${t.epoch}.${t.seq + 5}`).reset, true, "a cursor from the future is not trusted");
	assert.equal(t.page(42).reset, true);
});

test("a replaced or truncated file starts a new generation: old cursors reset", async () => {
	const c = file();
	c.user("a");
	c.user("b");
	const t = transcript();
	await t.update(c.read);
	const old = t.page(null).cursor;
	c.f.text = "";
	c.f.key = "1:2";
	c.user("fresh");
	await t.update(c.read);
	const r = t.page(old);
	assert.equal(r.reset, true);
	assert.deepEqual(r.items.map((i) => i.text), ["fresh"]);
});

test("at most 1 MiB of items per reply, oldest dropped and counted", async () => {
	const c = file();
	for (let i = 0; i < 5; i++) c.user("y".repeat(300_000));
	const t = transcript();
	await t.update(c.read);
	const r = t.page(null);
	assert.ok(r.items.reduce((n, i) => n + Buffer.byteLength(JSON.stringify(i)), 0) <= SUB_GET_MAX_BYTES);
	assert.equal(r.items.length + r.truncated, 5);
	assert.ok(r.truncated >= 2);
});

test("branchOf follows parentId from the newest entry (abandoned branches are left out)", async () => {
	const es = [
		{ id: "a", parentId: null },
		{ id: "b", parentId: "a" },
		{ id: "c", parentId: "a" },
	];
	assert.deepEqual(branchOf(es).map((e) => e.id), ["a", "c"]);
	assert.deepEqual(branchOf([{ id: "x", parentId: "x" }]).map((e) => e.id), ["x"]);
	assert.deepEqual(branchOf([]), []);
});

test("an unreadable file reports false and keeps what was read", async () => {
	const c = file();
	c.user("a");
	const t = transcript();
	await t.update(c.read);
	assert.equal(await t.update(async () => undefined), false);
	assert.equal(t.page(null).items.length, 1);
});


test("oversized appended record advances past the delimiter to subsequent normal messages", async () => {
	const c = file(), t = transcript();
	c.user("first"); await t.update(c.read);
	c.user("x".repeat(READ_CHUNK_BYTES + 100)); c.user("after");
	await t.update(c.read); await t.update(c.read);
	assert.equal(t.page(null).items.at(-1)?.text, "after");
});

test("switching visible branches invalidates the old cursor and removes abandoned items", async () => {
	const c = file(), t = transcript();
	const root = c.user("root"); c.user("abandoned"); await t.update(c.read);
	const old = t.cursor(); c.append({ parentId: root, type: "message", message: { role: "user", content: "replacement" } });
	await t.update(c.read);
	assert.equal(t.page(old).reset, true);
	assert.deepEqual(t.page(old).items.map((i) => i.text), ["root", "replacement"]);
});

test("the retained tail is at most 400 entries and 2 MiB, including large appended messages", async () => {
	const c = file(), t = transcript();
	for (let i = 0; i < 500; i++) c.user(String(i));
	await t.update(c.read);
	assert.equal(t.entries.length, 400); assert.equal(MAX_ENTRIES, 400);
	for (let i = 0; i < 6; i++) { c.user(String(i).repeat(480000)); await t.update(c.read); }
	assert.ok(t.entries.length <= 4); assert.equal(TRANSCRIPT_BYTES, 2 << 20);
	assert.ok(t.bytes <= TRANSCRIPT_BYTES); assert.ok(Buffer.byteLength(JSON.stringify(t.entries)) <= TRANSCRIPT_BYTES);
});

test("same epoch cursor predating retained history resets to a fresh tail", async () => {
	const c = file(), t = transcript();
	const empty = t.cursor();
	c.user("first"); await t.update(c.read);
	assert.equal(t.page(empty).reset, false);
	const old = t.cursor();
	for (let n = 0; n <= MAX_ENTRIES; n++) c.user(`line ${n}`);
	await t.update(c.read);
	assert.deepEqual(t.page(old), { ...t.page(null), reset: true });
	assert.equal(t.page(`${t.epoch}.${t.entries[0].ver}`).reset, false);
});

test("oversized transcript entries keep a bounded branch placeholder before the next valid item", async () => {
	for (const body of [Array(1000).fill(null), [{ type: "toolCall", arguments: { wide: Array(8000).fill(0) } }],
		[{ type: "text", text: "x".repeat(SUB_GET_MAX_BYTES) }], [{ type: "text", text: "x".repeat(READ_CHUNK_BYTES + 200) }]]) {
		const c = file(), t = transcript();
		c.user("before"); await t.update(c.read);
		const cursor = t.cursor();
		c.assistant(body); c.user("after");
		await t.update(c.read); await t.update(c.read);
		assert.deepEqual(t.page(null).items.map((r) => r.text), ["before", "entry too large to show", "after"]);
		const delta = t.page(cursor);
		assert.equal(delta.reset, false); assert.deepEqual(delta.items.map((r) => r.id), ["e2", "e3"]);
		assert.ok(t.entries[1].bytes < 1024);
	}
});
