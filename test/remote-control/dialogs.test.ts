import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { dialogDetails, DialogTracker, type DialogAnswer } from "../../lib/remote-control/dialogs.ts";

const select = { method: "select", title: "Pick", options: ["first", "second"] } as const;

const err = (message: string) => ({ message });

test("dialogDetails accepts and copies each supported method and exact limits", () => {
	const choice = { ...select, title: "🍀".repeat(200), options: Array(100).fill("x".repeat(500)) };
	const copy = dialogDetails(choice);
	assert.deepEqual(copy, choice);
	assert.notEqual(copy?.method === "select" && copy.options, choice.options);
	for (const d of [
		{ method: "confirm", title: "Yes?", message: "m".repeat(4000) },
		{ method: "input", title: "Enter", placeholder: "p".repeat(200) },
		{ method: "input", title: "Enter" },
		{ method: "editor", title: "Edit", prefill: "é".repeat(16 * 1024) },
		{ method: "editor", title: "Edit" },
	]) assert.deepEqual(dialogDetails(d), d);
});

test("dialogDetails does not offer malformed, oversized or custom dialogs", () => {
	for (const details of [
		null, [], {}, { ...select, method: "custom" }, { ...select, title: 7 }, { ...select, title: "🍀".repeat(201) },
		{ ...select, options: [] }, { ...select, options: Array(101).fill("a") }, { ...select, options: [0] },
		{ ...select, options: ["s".repeat(501)] }, { ...select, options: Array(1) },
		{ method: "confirm", title: "Yes?" }, { method: "confirm", title: "Yes?", message: "m".repeat(4001) },
		{ method: "input", title: "Enter", placeholder: null }, { method: "input", title: "Enter", placeholder: "p".repeat(201) },
		{ method: "editor", title: "Edit", prefill: "é".repeat(16 * 1024) + "x" },
	]) assert.equal(dialogDetails(details), undefined);
});

test("dialog_answer validates id, exclusive answer shape and method before consuming an id", () => {
	const results: DialogAnswer[] = [];
	const dialogs = new DialogTracker(() => {});
	dialogs.open(dialogDetails(select)!, undefined, answer => results.push(answer));
	const id = dialogs.state!.id;
	assert.match(id, /^d[0-9a-f]{1,32}$/);
	for (const cmd of [
		null, [], { id: "q12", value: "first" }, { id: "dABC", value: "first" }, { id: "d" + "a".repeat(33), value: "first" },
		{ id }, { id, value: "third" }, { id, value: 1 }, { id, confirmed: false }, { id, cancelled: false },
		{ id, cancelled: true, value: "first" }, { id, value: "first", confirmed: false },
	]) assert.throws(() => dialogs.answer(cmd), err("bad_request"));
	assert.equal(dialogs.state!.id, id);
	assert.deepEqual(dialogs.answer({ id, value: "second" }), {});
	assert.deepEqual(results, [{ value: "second" }]);
	assert.throws(() => dialogs.answer({ id, cancelled: true }), err("gone"));
	assert.throws(() => dialogs.answer({ id: "d0", value: "first" }), err("gone"));
});

test("dialog_answer accepts No, empty input, explicit cancel and 256 KiB of editor text", () => {
	const seen: DialogAnswer[] = [];
	const dialogs = new DialogTracker(() => {});
	for (const [method, answer] of [
		["confirm", { confirmed: false }], ["input", { value: "" }],
		["editor", { value: "é".repeat(128 * 1024) }], ["select", { cancelled: true }],
	] as const) {
		dialogs.open(dialogDetails({ method, title: "Prompt", message: "", options: ["one"] })!, undefined, a => seen.push(a));
		const id = dialogs.state!.id;
		assert.throws(() => dialogs.answer({ id, value: "é".repeat(128 * 1024) + "x" }), err("bad_request"));
		assert.deepEqual(dialogs.answer({ id, ...answer }), {});
		assert.deepEqual(seen.at(-1), answer);
	}
});

test("dialog state offers the oldest, counts further open dialogs and removes locally closed dialogs", () => {
	const dialogs = new DialogTracker(() => {});
	const closeFirst = dialogs.open(dialogDetails(select)!, undefined, () => {})!;
	const id = dialogs.state!.id;
	const closeSecond = dialogs.open({ method: "editor", title: "Edit" }, undefined)!;
	const closeThird = dialogs.open({ method: "input", title: "Enter" }, undefined, () => {})!;
	assert.equal(dialogs.state!.id, id);
	assert.equal(dialogs.state!.more, 2);
	closeThird();
	assert.equal(dialogs.state!.more, 1);
	closeFirst();
	assert.throws(() => dialogs.answer({ id, value: "first" }), err("gone"));
	const editor = dialogs.state!;
	assert.equal(editor.method, "editor");
	assert.equal(editor.readOnly, true);
	assert.equal(editor.more, 0);
	assert.throws(() => dialogs.answer({ id: editor.id, cancelled: true }), err("bad_request"));
	closeSecond();
	assert.equal(dialogs.state, null);
});

test("answerable dialogs take precedence over older read-only editors, preserving FIFO within each group", () => {
	const dialogs = new DialogTracker(() => {});
	const closeEditor = dialogs.open({ method: "editor", title: "First editor" }, undefined)!;
	const closeOtherEditor = dialogs.open({ method: "editor", title: "Next editor" }, undefined)!;
	const closeConfirm = dialogs.open({ method: "confirm", title: "First answerable", message: "" }, undefined, () => {})!;
	const closeInput = dialogs.open({ method: "input", title: "Next answerable" }, undefined, () => {})!;
	assert.equal(dialogs.state!.title, "First answerable");
	assert.equal(dialogs.state!.more, 3);
	closeConfirm();
	assert.equal(dialogs.state!.title, "Next answerable");
	closeInput();
	assert.equal(dialogs.state!.title, "First editor");
	assert.equal(dialogs.state!.more, 1);
	closeEditor();
	assert.equal(dialogs.state!.title, "Next editor");
	closeOtherEditor();
	assert.equal(dialogs.state, null);
});

test("an expired id is gone even before the timer fires, and the timer clears state without an answer", async () => {
	let now = Date.now();
	let changes = 0;
	const dialogs = new DialogTracker(() => changes++, () => now);
	const payload = { method: "input", title: "Enter" } as const;
	dialogs.open(payload, now + 1000, () => assert.fail("expired dialog answered"));
	const id = dialogs.state!.id;
	now += 1000;
	assert.throws(() => dialogs.answer({ id, value: "late" }), err("gone"));
	dialogs.open(payload, now + 5, () => assert.fail("expired dialog answered"));
	await sleep(25);
	assert.equal(dialogs.state, null);
	assert.equal(changes, 4);
});
