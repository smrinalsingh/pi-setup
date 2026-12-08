import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSeenGate, isTerminalPresenceInput, supportsTerminalPresence } from "../../lib/remote-control/presence.ts";

test("only a TUI attached to a hub advertising presence observes input", () => {
	assert.equal(supportsTerminalPresence("tui", ["subagents", "presence"]), true);
	for (const mode of ["rpc", "print", "json"]) assert.equal(supportsTerminalPresence(mode, ["presence"]), false);
	for (const features of [undefined, [], ["subagents"], "presence"]) assert.equal(supportsTerminalPresence("tui", features), false);
});

test("seen is immediate on first input, rate-limited during bursts, and immediate again after silence", () => {
	let clock = 0;
	const input = createSeenGate(() => clock);
	assert.equal(input("k", true), true);
	for (clock = 0; clock < 20_000; clock += 100) assert.equal(input("j", true), false);
	clock = 19_999;
	assert.equal(input("j", true), false);
	clock++;
	assert.equal(input("j", true), true, "exactly 20 s since last seen, not last input");
	clock++;
	assert.equal(input("j", true), false);
	clock += 120_000;
	assert.equal(input("k", true), true);
});

test("detached or disconnected input is dropped, without replay or spending the next seen", () => {
	let clock = 42;
	const input = createSeenGate(() => clock);
	assert.equal(input("a", false), false);
	assert.equal(input("\x1b[6;16;8t", true), false);
	assert.equal(input("a", true), true);
	clock += 10_000;
	assert.equal(input("a", false), false);
	assert.equal(input("a", true), false, "a reconnect within the interval is still throttled");
	clock += 10_000;
	assert.equal(input("a", true), true);
});

test("terminal keys, key repeats, and a bracketed paste count without needing Enter", () => {
	for (const input of ["a", "中", "😀", "\r", "\x03", "\x1bf", "\x1b[A", "\x1b[1;5D", "\x1bOR", "\x1b[13~",
		"\x1b[97::97;2:1u", "\x1b[97;1:2u", "\x1b[27;5;97~", "\x1b[200~line 1\nline 2\x1b[201~"]) {
		assert.equal(isTerminalPresenceInput(input), true, JSON.stringify(input));
	}
});

test("reports, focus changes, releases and unrecognised terminal sequences are not user input", () => {
	for (const input of ["", "\x1b", "\x1b[6;20;10t", "\x1b[1;2R", "\x1b[?1;2c", "\x1b[?7u", "\x1b[?2026;1$y",
		"\x1b]11;rgb:ffff/ffff/ffff\x07", "\x1b[I", "\x1b[O", "\x1b[97;1:3u", "\x1b[1;1:3A", "\x1b[999~", "\x1b[9999999u", "\x1b[", "\x1b[200~"]) {
		assert.equal(isTerminalPresenceInput(input), false, JSON.stringify(input));
	}
});

test("mouse reports never count, including button presses, wheel ticks and motion", () => {
	for (const code of [0, 1, 2, 4, 64, 65, 72, 3, 32, 35, 48, 255]) assert.equal(isTerminalPresenceInput(`\x1b[<${code};12;2M`), false);
	assert.equal(isTerminalPresenceInput("\x1b[<0;12;2m"), false);
});

// Use pi's actual peer dependency, including on a managed install with no repo-local node_modules.
const require = createRequire(import.meta.url);
function resolvePiTui(): string {
	const pkg = "@earendil-works/pi-tui";
	try {
		return require.resolve(pkg, { paths: [process.env.PI_PACKAGE_DIR ?? import.meta.dirname, import.meta.dirname] });
	} catch {
		const install = process.env.PI_MANAGED_INSTALL_ROOT ?? join(homedir(), ".pi", "agent", "install");
		const version = readFileSync(join(install, "current-version"), "utf8").trim();
		return require.resolve(pkg, { paths: [join(install, "releases", version)] });
	}
}
const { StdinBuffer } = require(resolvePiTui());

for (const [name, prefix, tail, nextKey] of [
	["focus after Escape", "\x1b", "[I", "x"],
	["SGR mouse inside CSI", "\x1b[<0;12", ";2M", "\x1b[A"],
	["legacy mouse inside its coordinates", "\x1b[M !", "!", "k"],
	["SS3 before its final byte", "\x1bO", "A", "\x1b[200~pasted\x1b[201~"],
	["OSC before its reply header", "\x1b]1", "1;rgb:ffff/ffff/ffff\x07", "k"],
]) {
	test(`StdinBuffer: split ${name} is not presence; the next independent key or paste is`, (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
		const buffer = new StdinBuffer();
		t.after(() => buffer.destroy());
		const input = createSeenGate(Date.now);
		const seen: string[] = [];
		const delivered: string[] = [];
		const observe = (data: string) => {
			delivered.push(data);
			if (input(data, true)) seen.push(data);
		};
		buffer.on("data", observe);
		// ProcessTerminal re-wraps StdinBuffer's paste event for onTerminalInput.
		buffer.on("paste", (text: string) => observe(`\x1b[200~${text}\x1b[201~`));

		buffer.process(prefix);
		assert.deepEqual(delivered, []);
		t.mock.timers.tick(50); // Exercise the real timeout path, without depending on scheduler latency.
		assert.equal(delivered.join(""), prefix);
		t.mock.timers.tick(40);
		buffer.process(tail);
		assert.equal(delivered.join(""), prefix + tail);
		t.mock.timers.tick(151);
		buffer.process(nextKey);
		assert.deepEqual(seen, [nextKey]);
	});
}
