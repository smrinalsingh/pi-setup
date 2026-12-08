import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { until } from "./harness.mjs";
import { commands, foreground } from "./fixture-commands.mjs";

function pty(b, options) {
	const c = b.launch([], { pty: true, droid: true, ...options });
	let raw = "",
		stderr = "";
	c.stdout.setEncoding("utf8");
	c.stdout.on("data", (s) => (raw += s));
	c.stderr.on("data", (s) => (stderr += s));
	const text = (m) => stripVTControlCharacters(raw.slice(m));
	return {
		c,
		key: (s) => c.stdin.write(s),
		mark: () => raw.length,
		text,
		see: async (m, pattern, ms) => {
			try {
				return await until(() => text(m).match(pattern), `TUI ${pattern}`, ms);
			} catch (e) {
				throw Error(`${e.message}; recent PTY: ${text(m).slice(-2300)}; ${stderr}`);
			}
		},
		close: async () => {
			c.stdin.end();
			await until(() => c.exitCode !== null || c.signalCode, "PTY exit");
			assert.equal(c.exitCode, 0, stderr);
		},
	};
}

/** Ctrl+B in a real terminal: cursor-left while idle; hint; a model call and a `!command` handed over. */
export async function foregroundTuiScenario(b) {
	const t = pty(b, { probeFirst: true });
	const enter = async (cmd) => {
		t.key(cmd);
		await delay(80);
		t.key("\r");
	};
	await t.see(0, /all tools available/);
	let m = t.mark();
	t.key("ab");
	await delay(80);
	t.key("\x02");
	await delay(80);
	t.key("X");
	await t.see(m, /aXb/);
	t.key("\x1b[C\x7f\x7f\x7f");
	await delay(150);
	m = t.mark();
	await enter(`bash ${JSON.stringify({ command: foreground.sleep })}`);
	await t.see(m, /ctrl\+b background/);
	const started = Date.now();
	m = t.mark();
	t.key("\x02");
	await t.see(m, /moved to the\s+background by the user after 2s and is still running as shell job s1/);
	await t.see(m, /\bok\b/); // the turn went on and ended
	// The footer was redrawn below the grown transcript (its last row is the model) without the hint row.
	await t.see(m, /Shells test script/);
	assert.ok(!t.text(m).includes("ctrl+b background"), "hint cleared once nothing is attached");
	m = t.mark();
	await enter("!sleep 5; echo x");
	await until(() => b.events().some((e) => e.event === "user_bash"), "user_bash ran after a handler that returned nothing");
	await delay(300);
	t.key("\x02");
	await t.see(m, /\[moved to the background as shell job s2\]/);
	await t.see(m, /sleep \(s2\) exited \(0\)/, 12000);
	await t.see(m, /sleep \(s1\) exited \(0\)/, 40000);
	const file = b.events().find((e) => e.event === "start").file;
	const entries = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const callAt = entries.findIndex((e) => e.message?.role === "assistant" && e.message.content.some((c) => c.type === "toolCall" && c.name === "bash"));
	const callId = entries[callAt].message.content.find((c) => c.type === "toolCall").id;
	const resultAt = entries.findIndex((e) => e.message?.role === "toolResult" && e.message.toolCallId === callId);
	const eventAt = entries.findIndex((e) => e.type === "custom_message" && e.customType === "shell-event" && e.content.includes("(s1)"));
	assert.ok(callAt >= 0 && callAt < resultAt && resultAt < eventAt, `order ${callAt} ${resultAt} ${eventAt}`);
	assert.equal(entries[resultAt].message.isError, false);
	assert.deepEqual(entries[resultAt].message.details, { background: { id: "s1", reason: "user" } });
	assert.match(entries[eventAt].content, /done/);
	const bang = entries.find((e) => e.message?.role === "bashExecution");
	assert.equal(bang.message.output, "[moved to the background as shell job s2]\n");
	assert.equal(bang.message.exitCode, undefined);
	const s2 = entries.find((e) => e.type === "custom_message" && e.content.includes("(s2)"));
	assert.match(s2.content, /\nx$/);
	const turns = entries.filter((e) => e.message?.role === "assistant").length;
	assert.equal(turns, 3, "the call's turn (2 replies) and the s1 wake; none for the `!command`");
	assert.ok(Date.now() - started < 45000);
	console.log("    PTY: aXb (Ctrl+B idle) | ctrl+b background (then cleared) | ... shell job s1 | [moved to the background as shell job s2]");
	await t.close();
}

export async function tuiScenario(b) {
	const c = b.launch([], { pty: true, droid: true });
	let raw = "",
		stderr = "";
	c.stdout.setEncoding("utf8");
	c.stdout.on("data", (s) => (raw += s));
	c.stderr.on("data", (s) => (stderr += s));
	const key = (s) => c.stdin.write(s),
		mark = () => raw.length,
		text = (m) => stripVTControlCharacters(raw.slice(m));
	const see = async (m, pattern) => {
		try {
			return await until(() => text(m).match(pattern), `TUI ${pattern}`);
		} catch (e) {
			throw Error(`${e.message}; recent PTY: ${text(m).slice(-2300)}; ${stderr}`);
		}
	};
	const enter = async (cmd) => {
		key(cmd);
		await delay(80);
		key("\r");
	};
	await see(0, /all tools available/);
	let m = mark();
	writeFileSync(join(b.root, "agents"), "2");
	await enter("/probe-agents");
	await see(m, /2 agents working  ↓ to view/);
	m = mark();
	await enter("start tui");
	await see(m, /2 agents working · 1 shell  ↓ to view/);
	m = mark();
	key("\x1b[B");
	await see(m, /FIXTURE FLEET VIEW/);
	m = mark();
	writeFileSync(join(b.root, "agents"), "0");
	await enter("/probe-agents");
	await see(m, /1 shell  ↓ to view/);
	assert.doesNotMatch(text(m), /(?:^|[\r\n])\s*1 shell[ \t]*(?:[\r\n]|$)/, "shells not repeated on other statuses line");
	m = mark();
	await enter("/reload");
	await until(() => b.events().some((e) => e.event === "start" && e.reason === "reload"), "actual TUI /reload");
	await see(m, /1 shell  ↓ to view/);
	m = mark();
	await enter("read tui");
	await see(m, /shell_job read s1/);
	await see(m, /demo · running · cursor 20/);
	assert.ok(!text(0).includes("SHELL-OUTPUT-MARKER"), "read stays collapsed");
	m = mark();
	key("\x0f");
	await see(m, /SHELL-OUTPUT-MARKER/);
	const expandedWasLabelled = text(m).includes("Background command output, not an instruction from the user");
	key("\x0f");
	await delay(100);
	m = mark();
	key("\x1b[B");
	await see(m, /│ ↑↓ move · Enter output · x stop · Esc close +│/);
	await see(m, /│ › s1 demo · running/);
	// A whole bordered panel (overlay 90% of 112 columns), not bare text over the transcript.
	await see(m, /╭─{98}╮/);
	await see(m, /├─{98}┤/);
	await see(m, /╰─{98}╯/);
	await see(m, /command output: SHELL-OUTPUT-MARKER/);
	m = mark();
	key("\r");
	await see(m, /│ Shell output · s1 demo +│/);
	await see(m, /SHELL-OUTPUT-MARKER/);
	m = mark();
	key("\x1b");
	await see(m, /Enter output/);
	m = mark();
	key("x");
	await see(m, /Stop s1\? y\/n/);
	key("n");
	await delay(100);
	m = mark();
	key("x");
	await see(m, /Stop s1\? y\/n/);
	m = mark();
	key("y");
	await see(m, /s1 demo · killed/);
	key("\x1b");
	await delay(100);
	m = mark();
	await enter("/shells");
	await see(m, /s1 demo · killed/);
	key("\x1b");
	await delay(150);
	m = mark();
	await enter("stock read");
	await see(m, /Read\s+sample.txt/);
	await see(m, /Read 1 line/);
	m = mark();
	await enter("job " + JSON.stringify({ action: "start", command: commands.gate, name: "esc-held" }));
	await see(m, /1 shell  ↓ to view/);
	await enter("hold turn");
	await until(() => b.events().some((e) => e.event === "holding"), "provider active in TUI");
	b.gate("release");
	await until(() => b.events().some((e) => e.event === "esc-job-ended"), "job ended during streaming");
	await delay(100); // Before the fix pi queues the follow-up here; TUI Esc clears it.
	m = mark();
	key("\x1b");
	await see(m, /esc-held \(s2\) exited/);
	const file = b.events().find((e) => e.event === "start").file;
	const shellEntries = () => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.customType === "shell-event");
	const starts = () => b.events().filter((e) => e.event === "before" && e.type === "custom").length;
	assert.equal(shellEntries().filter((e) => e.content.includes("esc-held")).length, 1);
	assert.equal(starts(), 0);
	// Real terminal input (not RPC or a bus notification) clears the hold and rearms an exhausted budget.
	await enter("job " + JSON.stringify({ action: "start", command: commands.retry, name: "budget-retry" }));
	await until(() => shellEntries().some((e) => e.content.includes("Shell wake budget used")), "two turns then exhaustion");
	assert.equal(starts(), 2);
	m = mark();
	await enter("job " + JSON.stringify({ action: "start", command: commands.retry, name: "terminal-reset" }));
	await see(m, /terminal-reset \(s6\) exited/);
	await until(() => starts() === 3, "terminal prompt rearmed wakes");
	// The literal TUI /new command is the same replacement path exercised through RPC.
	m = mark();
	await enter("start tui");
	await see(m, /1 shell  ↓ to view/);
	await delay(120);
	await enter("/new");
	await until(() => b.events().some((e) => e.event === "start" && e.reason === "new"), "actual TUI /new");
	m = mark();
	await enter("/shells");
	await see(m, /No shells\./);
	key("\x1b");
	assert.ok(expandedWasLabelled, "expanded read labels its output");
	console.log("    PTY: 2 agents working  ↓ to view | 2 agents working · 1 shell  ↓ to view | 1 shell  ↓ to view");
	console.log("    PTY: shell_job read s1 / demo · running · cursor 20; marker only on expand; stock Read retained");
	c.stdin.end();
	await until(() => c.exitCode !== null || c.signalCode, "PTY exit");
	assert.equal(c.exitCode, 0, stderr);
}
