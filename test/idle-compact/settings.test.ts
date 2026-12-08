import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandCompletions, DEFAULT_SETTINGS, loadSettings, parseCommand, saveSettings, tokenFloor } from "../../lib/idle-compact/settings.ts";

test("settings default per field, accept a file-only short delay and low floor, and save privately", t => {
	const dir = mkdtempSync(join(tmpdir(), "idle-compact-settings-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "idle-compact.json");
	assert.deepEqual(loadSettings(file), DEFAULT_SETTINGS);
	writeFileSync(file, "not json");
	assert.deepEqual(loadSettings(file), DEFAULT_SETTINGS);
	writeFileSync(file, '{"enabled":false,"minTokens":0,"afterMinutes":58}');
	assert.deepEqual(loadSettings(file), { ...DEFAULT_SETTINGS, enabled: false });
	const settings = { enabled: true, minTokens: 1_000, afterMinutes: 0.05 };
	saveSettings(file, settings);
	assert.deepEqual(loadSettings(file), settings);
	assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("command bounds are inclusive; no afterMinutes command", () => {
	assert.equal(parseCommand("  "), "status");
	assert.deepEqual(parseCommand("on"), { enabled: true });
	assert.deepEqual(parseCommand(" off "), { enabled: false });
	assert.deepEqual(parseCommand("min 50000"), { minTokens: 50_000 });
	assert.deepEqual(parseCommand("min 1000000"), { minTokens: 1_000_000 });
	for (const arg of ["min 49999", "min 1000001", "min 50000.1", "min 5e4", "min", "afterMinutes 20"]) assert.equal(parseCommand(arg), "invalid");
	assert.equal(tokenFloor(DEFAULT_SETTINGS, 200_000), 100_000);
	assert.equal(tokenFloor(DEFAULT_SETTINGS, 600_000), 200_000);
});

test("the command suggests what can come next, and every suggestion is a valid command", () => {
	assert.deepEqual(commandCompletions("")?.map(item => item.value), ["on", "off", "min "]);
	assert.deepEqual(commandCompletions("o")?.map(item => item.value), ["on", "off"]);
	assert.deepEqual(commandCompletions("OF")?.map(item => item.value), ["off"]);
	assert.deepEqual(commandCompletions("m")?.map(item => item.label), ["min <tokens>"]);
	assert.deepEqual(commandCompletions("min ")?.map(item => item.value), ["min 100000", "min 200000", "min 300000", "min 500000"]);
	assert.deepEqual(commandCompletions("min 3")?.map(item => item.value), ["min 300000"]);
	assert.equal(commandCompletions("min 7"), null);
	assert.equal(commandCompletions("x"), null);
	assert.equal(commandCompletions("on now"), null);
	for (const item of [...commandCompletions("o")!, ...commandCompletions("min ")!]) assert.notEqual(parseCommand(item.value), "invalid");
});
