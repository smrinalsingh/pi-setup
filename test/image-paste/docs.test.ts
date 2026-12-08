import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const guide = readFileSync(new URL("../../docs/image-paste.md", import.meta.url), "utf8");

test("docs/image-paste.md keeps the gestures table and documents the updated platform limits", () => {
	assert.match(guide, /\| Clipboard holds \| Linux \| Windows Terminal \|/);
	assert.match(guide, /UNC, device paths and remote file URLs are never opened/);
	assert.match(guide, /mapped drive letter or a local link is treated as local/);
	assert.match(guide, /cannot be cancelled or size-checked before the copy/);
	assert.doesNotMatch(guide, /^EOF$/m);
});

test("docs/image-paste.md documents the label limit for reordered or dropped template arguments", () => {
	assert.match(guide, /template that drops or reorders its arguments/);
});
