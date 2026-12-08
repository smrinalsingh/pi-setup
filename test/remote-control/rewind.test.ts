import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ALT_MAX,
	altCounts,
	checkRewind,
	cutText,
	type Entry,
	filePositions,
	FORK_INPUT_GRACE_MS,
	forkAdmissionRefusal,
	headerSessionId,
	IMAGES_OMITTED_MAX,
	isTreeCommandText,
	listVersions,
	messageReply,
	navigateMove,
	rewindMove,
	newestLeaf,
	childrenIndex,
	parseTreeArgs,
	readFirstLine,
	recordedOrigin,
	REWIND_ERRORS,
	REWIND_TEXT_MAX,
	sessionOrigin,
	treeCommandText,
	treeInvocationName,
	VERSION_TEXT_MAX,
	VERSIONS_MAX,
} from "../../lib/remote-control/rewind.ts";

let n = 0;
const user = (id: string, parentId: string | null, content: any = `text of ${id}`): Entry => ({
	type: "message",
	id,
	parentId,
	timestamp: `2026-12-03T10:00:${String(n++ % 60).padStart(2, "0")}.000Z`,
	message: { role: "user", content, timestamp: 1000 + n },
});
const asst = (id: string, parentId: string): Entry => ({ type: "message", id, parentId, message: { role: "assistant", content: [] } });
const other = (id: string, parentId: string | null, type = "model_change"): Entry => ({ type, id, parentId });

// m0 ─ u1 ─ a1 ─ u2 ─ a2 ─ u3 ─ a3        (current branch: leaf a3)
//                └ u2b ─ a2b ─ u4b ─ a4b  (an older version of u2)
//                └ u2c                    (another, without a reply)
const session = () => {
	const entries = [
		other("m0", null),
		user("u1", "m0"),
		asst("a1", "u1"),
		user("u2b", "a1"),
		asst("a2b", "u2b"),
		user("u4b", "a2b"),
		asst("a4b", "u4b"),
		user("u2c", "a1"),
		user("u2", "a1"),
		asst("a2", "u2"),
		user("u3", "a2"),
		asst("a3", "u3"),
	];
	const byId = new Map(entries.map((e) => [e.id, e]));
	const branchTo = (leaf: string) => {
		const out: Entry[] = [];
		for (let e = byId.get(leaf); e; e = e.parentId ? byId.get(e.parentId) : undefined) out.unshift(e);
		return out;
	};
	return { entries, branch: branchTo("a3"), branchTo };
};

const idle = { idle: true, compacting: false, pendingMessages: false, saved: true };

test("checks: malformed id, busy (idle, compacting, pending), local id, unknown, not a user message, off the branch", () => {
	const { entries, branch } = session();
	const check = (op: any, entryId: unknown, over: object = {}) => checkRewind({ op, entryId, entries, branch, ...idle, ...over });
	for (const bad of ["", "a b", "x".repeat(129), 12, undefined, "../x"]) assert.deepEqual(check("rewind", bad), { ok: false, error: "bad_request" });
	for (const over of [{ idle: false }, { compacting: true }, { pendingMessages: true }]) {
		for (const op of ["rewind", "fork", "versions", "navigate"]) assert.deepEqual(check(op, "u2", over), { ok: false, error: "pi is working. Stop it first." });
	}
	assert.deepEqual(check("rewind", "l7"), { ok: false, error: "This message cannot be used yet. Try again in a moment." });
	assert.deepEqual(check("rewind", "deadbeef"), { ok: false, error: "This message is no longer part of the conversation." });
	assert.deepEqual(check("rewind", "a2"), { ok: false, error: REWIND_ERRORS.gone }, "an assistant message");
	assert.deepEqual(check("rewind", "m0"), { ok: false, error: REWIND_ERRORS.gone });
	for (const op of ["rewind", "fork", "versions"]) assert.deepEqual(check(op, "u2b"), { ok: false, error: REWIND_ERRORS.gone }, op);
	const ok = check("rewind", "u2");
	assert.equal(ok.ok, true);
	assert.equal(ok.ok && ok.entry.id, "u2");
});

test("fork needs a saved session file", () => {
	const { entries, branch } = session();
	assert.deepEqual(checkRewind({ op: "fork", entryId: "u3", entries, branch, ...idle, saved: false }), { ok: false, error: "This session has not been saved yet." });
	assert.equal(checkRewind({ op: "fork", entryId: "u3", entries, branch, ...idle }).ok, true);
	assert.equal(checkRewind({ op: "rewind", entryId: "u3", entries, branch, ...idle, saved: false }).ok, true, "only fork needs the file");
});

test("navigate: another version of a message on the branch, to its newest leaf; not the current one", () => {
	const { entries, branch } = session();
	const nav = (entryId: string) => checkRewind({ op: "navigate", entryId, entries, branch, ...idle });
	const byId = (id: string) => entries.find((e) => e.id === id);
	assert.deepEqual(nav("u2b"), { ok: true, entry: byId("u2b"), target: byId("a4b") });
	assert.deepEqual(nav("u2c"), { ok: true, entry: byId("u2c"), target: byId("u2c") }, "no reply: the target is the user message itself");
	assert.deepEqual(nav("u2"), { ok: false, error: "This version is already shown." });
	assert.deepEqual(nav("u4b"), { ok: false, error: REWIND_ERRORS.gone }, "a message on another version's path is not a version of one on the branch");
});

test("tree moves: rewind of the current leaf goes to its parent, of a first message with nothing after it is refused; navigate to a user leaf lands before it (P1-6)", () => {
	const { entries } = session();
	const e = (id: string) => entries.find((x) => x.id === id)!;
	assert.deepEqual(rewindMove(e("u3"), "a3"), { target: "u3", expected: "a2", replyFrom: e("u3") });
	assert.deepEqual(rewindMove(e("u3"), "u3"), { target: "a2", expected: "a2", replyFrom: e("u3") }, "pi would do nothing for the leaf itself");
	const root = user("r", null);
	assert.deepEqual(rewindMove(root, "r"), { error: "There is nothing before this message to go back to." });
	assert.deepEqual(rewindMove(root, "x"), { target: "r", expected: null, replyFrom: root });
	assert.deepEqual(navigateMove(e("a4b")), { target: "a4b", expected: "a4b" });
	assert.deepEqual(navigateMove(e("u2c")), { target: "u2c", expected: "a1", replyFrom: e("u2c") }, "a version with nothing after it");
	const custom = { type: "custom_message", id: "cm", parentId: "a1" } as Entry;
	assert.deepEqual(navigateMove(custom), { target: "cm", expected: "cm" }, "pi lands elsewhere; the agent then answers with an error");
});

test("newestLeaf is the entry written last within the subtree; childrenIndex keeps file order", () => {
	const { entries } = session();
	const children = childrenIndex(entries);
	const pos = filePositions(entries);
	const leaf = (id: string) => newestLeaf(entries.find((e) => e.id === id)!, children, pos).id;
	assert.deepEqual(children.get("a1")!.map((e) => e.id), ["u2b", "u2c", "u2"]);
	assert.equal(leaf("u1"), "a3");
	assert.equal(leaf("u2b"), "a4b");
	assert.equal(leaf("a3"), "a3");
});

test("versions and navigate: an older child extended later is the newest path (P1-8)", () => {
	// v ─ a ─ x1 ─ ax1 ─ y1 ─ ay1   (x1 written first, extended last)
	//       └ x2 ─ ax2               (x2 written after x1, never extended)
	const entries: Entry[] = [other("m0", null), user("v", "m0"), asst("a", "v"), user("x1", "a"), asst("ax1", "x1"), user("x2", "a"), asst("ax2", "x2"), user("y1", "ax1"), asst("ay1", "y1"), user("w", "m0")];
	const branch = [entries[0], entries[9]];
	const r = checkRewind({ op: "navigate", entryId: "v", entries, branch, ...idle });
	assert.equal(r.ok && r.target!.id, "ay1");
	const v = listVersions(entries[9], entries);
	assert.deepEqual(v.map((x) => [x.entryId, x.messages]), [["v", 5], ["w", 0]], "a, x1, ax1, y1, ay1 on the path to the newest leaf");
});

test("versions: tool results and other entries are not counted in messages", () => {
	const entries: Entry[] = [user("v", null), asst("a", "v"), { type: "message", id: "t", parentId: "a", message: { role: "toolResult", content: [] } }, other("c", "t", "custom"), asst("a2", "c")];
	assert.equal(listVersions(entries[0], entries)[0].messages, 2);
});

test("versions: oldest first, current marked, text cut to 200, ts, entries below on the newest path", () => {
	const { entries } = session();
	const u2 = entries.find((e) => e.id === "u2")!;
	u2.message.content = [{ type: "text", text: "y".repeat(300) }, { type: "image", data: "AAAA", mimeType: "image/png" }];
	const v = listVersions(u2, entries);
	assert.deepEqual(v.map((x) => [x.entryId, x.current, x.messages]), [["u2b", false, 3], ["u2c", false, 0], ["u2", true, 3]]);
	assert.equal(v[2].text, "y".repeat(VERSION_TEXT_MAX));
	assert.equal(v[0].text, "text of u2b");
	assert.equal(v[0].ts, entries.find((e) => e.id === "u2b")!.message.timestamp);
	const solo = listVersions(entries.find((e) => e.id === "u3")!, entries);
	assert.deepEqual(solo.map((x) => [x.entryId, x.current, x.messages]), [["u3", true, 1]]);
});

test("versions: at most the newest 20", () => {
	const entries: Entry[] = [other("m0", null)];
	for (let i = 0; i < 25; i++) entries.push(user(`v${i}`, "m0"));
	const v = listVersions(entries.at(-1)!, entries);
	assert.equal(v.length, VERSIONS_MAX);
	assert.equal(v[0].entryId, "v5");
	assert.equal(v.at(-1)!.current, true);
});

test("versions: an old current version is kept with the newest 19 others; navigate accepts only listed rows (P1-7)", () => {
	const entries: Entry[] = [other("m0", null)];
	for (let i = 0; i < 25; i++) entries.push(user(`v${i}`, "m0"));
	const shown = entries[3]; // v2 is on the branch
	const branch = [entries[0], shown];
	const v = listVersions(shown, entries);
	assert.equal(v.length, VERSIONS_MAX);
	assert.deepEqual(v.map((x) => x.entryId), ["v2", ...Array.from({ length: 19 }, (_, i) => `v${i + 6}`)]);
	assert.equal(v.filter((x) => x.current).length, 1);
	assert.equal(v[0].current, true);
	const nav = (entryId: string) => checkRewind({ op: "navigate", entryId, entries, branch, ...idle });
	assert.deepEqual(nav("v5"), { ok: false, error: REWIND_ERRORS.gone }, "not listed");
	assert.equal(nav("v6").ok, true);
	const newestShown = [entries[0], entries.at(-1)!];
	assert.deepEqual(checkRewind({ op: "navigate", entryId: "v0", entries, branch: newestShown, ...idle }), { ok: false, error: REWIND_ERRORS.gone });
});

test("versions: ts is a non-negative integer, else the entry's time, else 0 (P2-2)", () => {
	const at = "2026-12-03T10:00:00.000Z";
	const mk = (id: string, ts: unknown, timestamp?: string): Entry => ({ type: "message", id, parentId: null, timestamp, message: { role: "user", content: id, timestamp: ts } });
	const entries = [mk("a", 1.5, at), mk("b", -3, at), mk("c", "x", at), mk("d", 7, at), mk("e", 2.5)];
	assert.deepEqual(listVersions(entries[0], entries).map((x) => x.ts), [Date.parse(at), Date.parse(at), Date.parse(at), 7, 0]);
});

test("alt: other user messages with the same parent, 1 to 99, absent when 0", () => {
	const { entries } = session();
	const alts = altCounts(entries);
	assert.deepEqual(Object.fromEntries(alts), { u2b: 2, u2c: 2, u2: 2 });
	const many: Entry[] = [other("m0", null)];
	for (let i = 0; i < 150; i++) many.push(user(`w${i}`, "m0"));
	assert.equal(altCounts(many).get("w3"), ALT_MAX);
	// Root user messages (no parent) are versions of each other too.
	assert.deepEqual(Object.fromEntries(altCounts([user("r1", null), user("r2", null)])), { r1: 1, r2: 1 });
});

// A real pi 1.7.0 session after "apple", "banana", going back before banana, "cherry": pi writes a system message
// entry before a user message whenever the system prompt changed, so banana and cherry have different parents.
const sys = (id: string, parentId: string): Entry => ({ type: "message", id, parentId, message: { role: "system", content: "", sections: { x: id } } });
const realSession = () => {
	const entries: Entry[] = [
		other("6e92b636", null, "model_change"),
		other("3e5d64c7", "6e92b636", "thinking_level_change"),
		sys("d0e16e27", "3e5d64c7"),
		user("f64f1a22", "d0e16e27", "apple"),
		asst("86ef9489", "f64f1a22"),
		sys("7b8698ac", "86ef9489"),
		user("f0ff1724", "7b8698ac", "banana"),
		asst("b1b2d99b", "f0ff1724"),
		sys("93288465", "7b8698ac"),
		user("5c5e3115", "93288465", "cherry"),
		asst("a6df9173", "5c5e3115"),
	];
	const byId = new Map(entries.map((e) => [e.id, e]));
	const branch: Entry[] = [];
	for (let e = byId.get("a6df9173"); e; e = e.parentId ? byId.get(e.parentId) : undefined) branch.unshift(e);
	return { entries, branch, byId };
};

test("versions across a system entry: the same anchor (nearest non-system message), not the same parent", () => {
	const { entries, branch, byId } = realSession();
	assert.deepEqual(Object.fromEntries(altCounts(entries)), { f0ff1724: 1, "5c5e3115": 1 }, "banana and cherry; apple has none");
	const v = listVersions(byId.get("5c5e3115")!, entries);
	assert.deepEqual(v.map((x) => [x.entryId, x.text, x.current, x.messages]), [["f0ff1724", "banana", false, 1], ["5c5e3115", "cherry", true, 1]]);
	assert.deepEqual(listVersions(byId.get("f64f1a22")!, entries).map((x) => x.entryId), ["f64f1a22"], "apple has no other version");
	const nav = (entryId: string) => checkRewind({ op: "navigate", entryId, entries, branch, ...idle });
	assert.deepEqual(nav("f0ff1724"), { ok: true, entry: byId.get("f0ff1724"), target: byId.get("b1b2d99b") });
	assert.deepEqual(nav("5c5e3115"), { ok: false, error: REWIND_ERRORS.current });
	assert.deepEqual(nav("f64f1a22"), { ok: false, error: REWIND_ERRORS.current });
	// Where a rewind lands is unchanged: the message's own parent, the system entry, as pi's /tree does.
	assert.deepEqual(rewindMove(byId.get("5c5e3115")!, "a6df9173"), { target: "5c5e3115", expected: "93288465", replyFrom: byId.get("5c5e3115") });
	assert.deepEqual(navigateMove(byId.get("5c5e3115")!), { target: "5c5e3115", expected: "93288465", replyFrom: byId.get("5c5e3115") });
});

test("versions of a first message: anchor none, through system, model and thinking entries", () => {
	const { entries, byId } = realSession();
	// apple again from the very start: a new system entry under the thinking change, then the message.
	entries.push(sys("aa000001", "3e5d64c7"), user("aa000002", "aa000001", "avocado"), asst("aa000003", "aa000002"));
	entries.push(user("aa000004", null, "apricot"));
	for (const e of entries.slice(-4)) byId.set(e.id, e);
	const branch = [byId.get("6e92b636")!, byId.get("3e5d64c7")!, byId.get("aa000001")!, byId.get("aa000002")!, byId.get("aa000003")!];
	const alts = altCounts(entries);
	assert.deepEqual([alts.get("f64f1a22"), alts.get("aa000002"), alts.get("aa000004")], [2, 2, 2]);
	assert.deepEqual(listVersions(byId.get("aa000002")!, entries).map((x) => [x.entryId, x.current]), [["f64f1a22", false], ["aa000002", true], ["aa000004", false]]);
	const nav = checkRewind({ op: "navigate", entryId: "f64f1a22", entries, branch, ...idle });
	assert.equal(nav.ok && nav.target!.id, "a6df9173", "apple's newest leaf");
	assert.equal(checkRewind({ op: "navigate", entryId: "f0ff1724", entries, branch, ...idle }).ok, false, "banana is not a version of avocado");
});

test("versions across a compaction entry (and a label and a custom entry) between the reply and the message", () => {
	// u1 ─ a1 ─ compaction ─ sys ─ u2 ─ a2
	//         └ label ─ custom ─ u2b
	const entries: Entry[] = [
		user("u1", null),
		asst("a1", "u1"),
		other("l1", "a1", "label"),
		other("c1", "l1", "custom"),
		user("u2b", "c1"),
		other("k1", "a1", "compaction"),
		sys("s1", "k1"),
		user("u2", "s1"),
		asst("a2", "u2"),
	];
	const branch = [entries[0], entries[1], entries[5], entries[6], entries[7], entries[8]];
	assert.deepEqual(Object.fromEntries(altCounts(entries)), { u2b: 1, u2: 1 });
	assert.deepEqual(listVersions(entries[7], entries).map((x) => [x.entryId, x.current]), [["u2b", false], ["u2", true]]);
	assert.deepEqual(checkRewind({ op: "navigate", entryId: "u2b", entries, branch, ...idle }), { ok: true, entry: entries[4], target: entries[4] });
	// A user message under another user message (through non-message entries) is not a version of it.
	const nested: Entry[] = [user("p", null), other("m", "p"), user("q", "m")];
	assert.deepEqual(Object.fromEntries(altCounts(nested)), {});
});

test("reply: text cut to 100 000, images in order within 6 MiB of base64, the rest and unknown types counted", () => {
	const img = (chars: number, mimeType = "image/png") => ({ type: "image", data: "A".repeat(chars), mimeType });
	const m = { role: "user", content: [{ type: "text", text: "hello" }, img(4), img(8), img(4), img(4, "image/bmp"), { type: "text", text: "world" }] };
	assert.deepEqual(messageReply(m, 9), {
		text: "hello\nworld",
		images: [{ data: "AAAA", mimeType: "image/png" }],
		imagesOmitted: 3,
	}, "stops at the first image that does not fit; the smaller one after it is counted too");
	const r = messageReply(m);
	assert.equal(r.images.length, 3);
	assert.equal(r.imagesOmitted, 1, "the bmp");
	assert.deepEqual(messageReply({ role: "user", content: "plain" }), { text: "plain", images: [], imagesOmitted: 0 });
	assert.equal(messageReply({ content: "z".repeat(REWIND_TEXT_MAX + 5) }).text.length, REWIND_TEXT_MAX);
	const emoji = "a".repeat(REWIND_TEXT_MAX - 1) + "😀";
	assert.equal(cutText(emoji, REWIND_TEXT_MAX), "a".repeat(REWIND_TEXT_MAX - 1), "no half surrogate pair");
	assert.equal(messageReply({ content: emoji }).text.length, REWIND_TEXT_MAX - 1);
});

test("reply: at most 20 images; malformed base64 is left out and counted; imagesOmitted at most 999 (P2-2)", () => {
	const ok = { type: "image", data: "AAAA", mimeType: "image/png" };
	const r = messageReply({ content: Array.from({ length: 25 }, () => ok) });
	assert.equal(r.images.length, 20);
	assert.equal(r.imagesOmitted, 5);
	const bad = messageReply({ content: [{ type: "image", data: "not base64!", mimeType: "image/png" }, { type: "image", data: "AAA", mimeType: "image/png" }, { type: "image", data: "", mimeType: "image/png" }, ok] });
	assert.deepEqual(bad, { text: "", images: [{ data: "AAAA", mimeType: "image/png" }], imagesOmitted: 3 }, "a malformed one does not stop the rest");
	assert.equal(messageReply({ content: Array.from({ length: 1000 }, () => ({ ...ok, mimeType: "image/bmp" })) }).imagesOmitted, IMAGES_OMITTED_MAX);
});

test("hidden command: only this token, a known op, a sequence number and an entry id", () => {
	const token = "f".repeat(48);
	const text = treeCommandText("rc-tree", token, { op: "rewind", seq: 3, entryId: "ab12cd34" });
	assert.equal(text, `/rc-tree ${token} rewind 3 ab12cd34`);
	assert.equal(treeCommandText("rc-tree:2", token, { op: "fork", seq: 4, entryId: "u1" }), `/rc-tree:2 ${token} fork 4 u1`);
	const args = text.slice("/rc-tree ".length);
	assert.deepEqual(parseTreeArgs(args, token), { op: "rewind", seq: 3, entryId: "ab12cd34" });
	assert.equal(parseTreeArgs(args, "e".repeat(48)), undefined, "another token");
	assert.equal(parseTreeArgs(args, ""), undefined, "no token");
	assert.equal(parseTreeArgs(`${token} versions 3 ab12cd34`, token), undefined);
	assert.equal(parseTreeArgs(`${token} rewind x ab12cd34`, token), undefined);
	assert.equal(parseTreeArgs(`${token} rewind 3 ab/12`, token), undefined);
	assert.equal(parseTreeArgs(`${token} rewind 3 ab12cd34 extra`, token), undefined);
	assert.equal(parseTreeArgs("", token), undefined);
	assert.deepEqual(parseTreeArgs(`  ${token}  fork 9 u1 `, token), { op: "fork", seq: 9, entryId: "u1" });
});

test("origin: the newest valid rc-origin entry written for this session wins; else the parent file's header id; else nothing", () => {
	const origin = (data: any, forSession = "me") => ({ type: "custom", id: `c${n++}`, parentId: null, customType: "rc-origin", data: { ...data, forSession } });
	assert.deepEqual(recordedOrigin([origin({ sessionId: "s1", entryId: "e1" }), origin({ sessionId: "s2" }), origin({ sessionId: "bad id" })], "me"), { sessionId: "s2" });
	assert.deepEqual(recordedOrigin([origin({ sessionId: "s1", entryId: "bad/id" })], "me"), undefined);
	assert.equal(recordedOrigin([{ type: "custom", id: "x", customType: "rc", data: { sessionId: "s1", forSession: "me" } }], "me"), undefined);
	const lines: Record<string, string> = { "/p.jsonl": JSON.stringify({ type: "session", id: "0199-parent", cwd: "/" }) };
	const read = (f: string) => lines[f];
	assert.deepEqual(sessionOrigin([origin({ sessionId: "s1", entryId: "e1" })], "me", "/p.jsonl", read), { sessionId: "s1", entryId: "e1" });
	assert.deepEqual(sessionOrigin([], "me", "/p.jsonl", read), { sessionId: "0199-parent" });
	assert.equal(sessionOrigin([], "me", "/missing.jsonl", read), undefined);
	assert.equal(sessionOrigin([], "me", undefined, read), undefined);
	// P1-9: A→B recorded in B; B→C made without the extension copies B's entry into C. C reports B (its header), not A.
	const copied = [origin({ sessionId: "A", entryId: "eA" }, "B")];
	assert.deepEqual(sessionOrigin(copied, "C", "/p.jsonl", read), { sessionId: "0199-parent" });
	assert.equal(recordedOrigin([origin({ sessionId: "A" }, undefined as any)], "C"), undefined, "a marker naming no session is ignored");
	assert.equal(headerSessionId('{"type":"message","id":"x"}'), undefined);
	assert.equal(headerSessionId("{not json"), undefined);
});

test("the hidden command's invocation name: the bare one when unique, else the one from this file; else none (P1-5)", () => {
	const same = (a: string, b: string) => a === b;
	const ext = (name: string, path: string) => ({ name, source: "extension", sourceInfo: { path } });
	assert.equal(treeInvocationName([ext("rc", "/me.ts"), ext("rc-tree", "/me.ts")], "/me.ts", same), "rc-tree");
	assert.equal(treeInvocationName([ext("rc-tree:1", "/other.ts"), ext("rc-tree:2", "/me.ts")], "/me.ts", same), "rc-tree:2");
	assert.equal(treeInvocationName([ext("rc-tree:1", "/other.ts"), ext("rc-tree:2", "/other2.ts")], "/me.ts", same), undefined, "not ours");
	assert.equal(treeInvocationName([ext("rc-tree:1", "/me.ts"), ext("rc-tree:2", "/me.ts")], "/me.ts", same), undefined, "cannot be told apart");
	assert.equal(treeInvocationName([{ name: "rc-tree", source: "prompt" }], "/me.ts", same), undefined, "a prompt template is not it");
	assert.equal(treeInvocationName([], "/me.ts", same), undefined);
	for (const t of ["/rc-tree x", "/rc-tree:2 tok rewind 1 u", "  /RC-TREE", "/rc-tree"]) assert.equal(isTreeCommandText(t), true, t);
	for (const t of ["/rc-trees", "rc-tree", "/rc", "please /rc-tree", undefined]) assert.equal(isTreeCommandText(t), false, String(t));
});

test("fork admission inside pi's before-fork step: idle, nothing pending, no input since (or just before) admission that has not settled (P0-1)", () => {
	const base = { idle: true, compacting: false, pendingMessages: false, admittedAt: 10_000, lastInputAt: undefined, lastSettledAt: undefined };
	const check = (over: object) => forkAdmissionRefusal({ ...base, ...over });
	assert.equal(check({}), undefined);
	for (const over of [{ idle: false }, { compacting: true }, { pendingMessages: true }]) assert.equal(check(over), REWIND_ERRORS.busy);
	assert.equal(check({ lastInputAt: 10_500 }), REWIND_ERRORS.busy, "an input after admission (still in preflight)");
	assert.equal(check({ lastInputAt: 10_000 - FORK_INPUT_GRACE_MS + 1 }), REWIND_ERRORS.busy, "shortly before");
	assert.equal(check({ lastInputAt: 10_000 - FORK_INPUT_GRACE_MS - 1 }), undefined, "long before");
	assert.equal(check({ lastInputAt: 10_500, lastSettledAt: 10_600 }), undefined, "it became a finished turn");
	assert.equal(check({ lastInputAt: 10_700, lastSettledAt: 10_600 }), REWIND_ERRORS.busy, "a newer input");
});

test("readFirstLine reads a bounded first line of a regular file only", () => {
	const dir = mkdtempSync(join(tmpdir(), "rc-rewind-"));
	try {
		const f = join(dir, "s.jsonl");
		writeFileSync(f, '{"type":"session","id":"abc"}\n{"type":"message"}\n');
		assert.equal(readFirstLine(f), '{"type":"session","id":"abc"}');
		assert.equal(readFirstLine(f, 10), undefined, "no newline within the bound");
		assert.equal(readFirstLine(dir), undefined, "a directory");
		assert.equal(readFirstLine(join(dir, "nope")), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
