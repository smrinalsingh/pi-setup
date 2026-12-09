import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { cleanNotice, NOTICE_MAX, wrapNotices } from "../../lib/remote-control/notices.ts";
import { noticeItem } from "../../lib/remote-control/items.ts";

function fakeUI() {
	const shown: [string, string | undefined][] = [];
	// pi 1.8.0 hands extensions a spread copy, so notify is an own writable data property.
	const ui = { ...{ notify(message: string, type?: string) { shown.push([message, type]); } } } as unknown as ExtensionUIContext;
	return { ui, shown };
}

test("every notify still reaches pi and is mirrored with its level", () => {
	const { ui, shown } = fakeUI();
	const seen: [string, string][] = [];
	const restore = wrapNotices("1.8.0", () => ui, (level, text) => seen.push([level, text]));
	assert.ok(restore);
	ui.notify("hello\nworld");
	ui.notify("careful", "warning");
	ui.notify("bad", "error");
	ui.notify("   ");
	assert.deepEqual(shown.map(s => s[0]), ["hello\nworld", "careful", "bad", "   "]);
	assert.deepEqual(seen, [["info", "hello\nworld"], ["warning", "careful"], ["error", "bad"]]);
	restore!();
	ui.notify("after");
	assert.equal(seen.length, 3);
	assert.equal(shown.at(-1)![0], "after");
});

test("a failing mirror never breaks pi's notify", () => {
	const { ui, shown } = fakeUI();
	wrapNotices("1.8.0", () => ui, () => { throw new Error("boom"); })!;
	ui.notify("still shown");
	assert.deepEqual(shown, [["still shown", undefined]]);
});

test("other pi versions are not wrapped", () => {
	const { ui } = fakeUI();
	const before = ui.notify;
	assert.equal(wrapNotices("1.9.0", () => ui, () => {}), undefined);
	assert.equal(ui.notify, before);
});

test("notices keep lines, drop escapes and control characters, and are capped", () => {
	assert.equal(cleanNotice("\x1b[31mred\x1b[0m\r\nnext\tcol\x07\u200b"), "red\nnext\tcol");
	assert.equal(cleanNotice("x".repeat(NOTICE_MAX + 50)).length, NOTICE_MAX);
	assert.deepEqual(noticeItem("n1", 5, "warning", "t"), { id: "n1", k: "note", ts: 5, sub: "notice", level: "warning", title: "Warning", text: "t" });
});
