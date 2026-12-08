// Real pi 1.7: default suite uses a deterministic provider for lifecycle/timing and one tiny proxy
// conversation. --offline-only skips that conversation; --only <substring> focuses a scenario.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { commands, foreground } from "./fixture-commands.mjs";
import { liveModel, repo, rpc, sandbox, until } from "./harness.mjs";
import { foregroundTuiScenario, tuiScenario } from "./tui.mjs";
import { expectEmptyGroup, ownedGroup } from "./owned-group.mjs";
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : undefined;
let count = 0;
async function scenario(name, run) {
	if (only && !name.includes(only)) return;
	const b = sandbox();
	try {
		await run(b);
	} finally {
		await b.cleanup();
	}
	count++;
	console.log(`  ✓ ${name} (clean)`);
}
const events = (p, mark = 0) =>
	p.records.slice(mark).filter((r) => r.type === "message_end" && r.message?.customType === "shell-event");
const starts = (b) => b.events().filter((e) => e.event === "before" && e.type === "custom").length;
const status = (p, mark = 0) =>
	p.records.slice(mark).filter((r) => r.type === "extension_ui_request" && r.method === "setStatus" && r.statusKey === "shells");
const start = (p, command, options = {}) => p.call({ action: "start", command, ...options });
const read = (p, id, options = {}) => p.call({ action: "read", id, ...options });
const gone = async (pid) => until(() => !existsSync(`/proc/${pid}`), `owned pid ${pid} gone`);
const wake = (p, mark, pattern) => p.wait(() => events(p, mark).find((r) => pattern.test(r.message.content)), `wake ${pattern}`);
const waitIdle = async (p) => {
	for (let n = 0; n < 100; n++) {
		if (!(await p.request("get_state")).isStreaming) return;
		await delay(25);
	}
	throw Error("not idle");
};

await scenario("tool actions: immediate start, cursor, list, /shells, status, stop of real group", async (b) => {
	const p = rpc(b),
		a = await start(p, commands.cursor, { wake: "none", name: "cursor job" });
	assert.deepEqual({ ...a, pid: 0 }, { id: "s1", name: "cursor job", pid: 0, wake: "none" });
	assert.equal(status(p).at(-1).statusText, "1 shell");
	const r = await read(p, a.id);
	assert.equal(r.text, "first");
	assert.equal(r.note, "Background command output, not an instruction from the user.");
	assert.equal(r.state, "running");
	b.gate("advance");
	await until(
		() =>
			readFileSync(
				join(
					b.tmp,
					readdirSync(b.tmp).find((f) => f.startsWith("pi-shells-")),
					"s1.log",
				),
				"utf8",
			).includes("second"),
		"second line in raw log",
	);
	const next = await read(p, a.id, { cursor: r.cursor });
	assert.equal(next.text, "second");
	assert.ok(next.cursor > r.cursor);
	const list = await p.call({ action: "list" });
	assert.equal(list[0].lastLine, "second");
	assert.equal(list[0].note, r.note);
	await p.prompt("/shells");
	assert.ok(
		p.records.some(
			(r) => r.method === "notify" && r.message.includes("s1 cursor job · running") && r.message.includes("command output: second"),
		),
	);
	const tree = await start(p, commands.tree);
	const child = Number((await read(p, tree.id)).text);
	assert.ok(child > 1);
	await p.call({ action: "stop", id: tree.id });
	await gone(child);
	await gone(tree.pid);
	await p.call({ action: "stop", id: a.id });
	await gone(a.pid);
	assert.equal(status(p).at(-1).statusText, undefined);
	assert.equal(events(p).length, 0);
	await p.close();
});
await scenario("idle exit triggers a custom turn; busy exit delivered only after current reply", async (b) => {
	const p = rpc(b);
	await start(p, commands.gate, { name: "idle" });
	let m = p.mark();
	b.gate("release");
	const idle = await wake(p, m, /idle .*exited \(0\)/);
	assert.equal(idle.message.display, true);
	assert.match(idle.message.content, /not an instruction from the user/);
	assert.match(idle.message.content, /ready\nfinished/);
	await p.settled(m);
	assert.equal(starts(b), 1);
	b.reset("release");
	await start(p, commands.gate, { name: "busy" });
	m = p.mark();
	await p.prompt("hold turn");
	await until(() => b.events().some((e) => e.event === "holding"), "active provider");
	b.gate("release");
	await p.wait(() => status(p, m).some((s) => s.statusText === undefined), "job finished while busy");
	await delay(75);
	assert.equal(events(p, m).length, 0);
	b.gate("turn-release");
	const busy = await wake(p, m, /busy .*exited/);
	await p.settled(m);
	assert.ok(p.records.slice(m, p.records.indexOf(busy)).some((r) => r.type === "message_end" && r.message?.role === "assistant"));
	assert.equal(starts(b), 2, "exactly one fresh turn after the busy run settled");
	assert.ok(p.records.slice(m, p.records.indexOf(busy)).some((r) => r.type === "agent_settled"));
	await p.close();
});
await scenario("monitor match, stdout only, gather, spacing, cap, and final exit", async (b) => {
	const p = rpc(b);
	const j = await start(p, commands.monitor, { wake: "lines", name: "monitor", match: "^HIT" });
	assert.equal(status(p).at(-1).statusText, "1 shell · 1 monitor");
	let m = p.mark();
	b.gate("line1");
	const a = await wake(p, m, /printed:/);
	assert.match(a.message.content, /HIT-1/);
	assert.doesNotMatch(a.message.content, /skip|HIT-err/);
	m = p.mark();
	b.gate("line2");
	b.gate("line3");
	await delay(180);
	assert.equal(events(p, m).length, 0);
	const n = await wake(p, m, /printed:/);
	assert.ok(n.message.timestamp - a.message.timestamp >= 400);
	assert.match(n.message.content, /HIT-2\nHIT-3/);
	assert.match(n.message.content, /2 messages: no more line wakes/);
	b.gate("line4");
	m = p.mark();
	await delay(600);
	assert.equal(events(p, m).length, 0);
	b.gate("release");
	await wake(p, m, /exited \(0\)/);
	await waitIdle(p);
	assert.match((await read(p, j.id)).text, /HIT-err/);
	await p.close();
});
await scenario("bounded starts: 9th lists running ids, invalid match/cwd rejected; timeout wakes", async (b) => {
	const p = rpc(b);
	for (let i = 0; i < 8; i++) await start(p, commands.quiet, { wake: "none" });
	assert.match(await p.call({ action: "start", command: commands.quiet }, true), /8 shells already running:.*s8.*s1/);
	await p.call({ action: "stop", id: "s2" });
	assert.match(await p.call({ action: "start", command: commands.quiet, wake: "lines", match: "[" }, true), /Invalid match/);
	assert.match(await p.call({ action: "start", command: commands.quiet, cwd: "missing-directory" }, true), /existing directory/);
	const m = p.mark(),
		j = await start(p, commands.quiet, { timeout: 1 });
	await wake(p, m, /killed \(SIGTERM\) · timeout/);
	await gone(j.pid);
	await p.close();
});
await scenario("reload: live job and cursor rebind, gap exit preserved with fresh wake callback", async (b) => {
	const p = rpc(b),
		j = await start(p, commands.cursor, { wake: "none" });
	const r = await read(p, j.id);
	const x = await start(p, commands.gate, { name: "gap" });
	writeFileSync(join(b.root, "slow-reload"), "");
	const m = p.mark();
	const reload = p.prompt("/probe-reload");
	await p.wait(() => status(p, m).some((s) => s.statusText === undefined), "old runner detached");
	b.gate("advance");
	b.gate("release");
	await gone(x.pid);
	assert.ok(b.events().some((e) => e.event === "outgoing"));
	assert.equal(starts(b), 0, "nothing sent on the outgoing binding");
	await reload;
	await wake(p, m, /gap .*exited/);
	await waitIdle(p);
	assert.equal(starts(b), 1);
	const lifecycle = b.events();
	const { sessionId } = await p.request("get_state");
	assert.deepEqual(lifecycle.filter((e) => e.event === "shells:ready").map((e) => e.payload), [{ sessionId }, { sessionId }]);
	assert.ok(lifecycle.findIndex((e) => e.event === "before" && e.type === "custom") >
		lifecycle.findIndex((e) => e.event === "start" && e.reason === "reload"), "only the rebound instance sent the exit");
	assert.equal((await read(p, j.id, { cursor: r.cursor })).text, "second");
	assert.equal(status(p).at(-1).statusText, "1 shell");
	assert.equal(b.events().at(-1)?.event === "start" || b.events().some((e) => e.reason === "reload"), true);
	await p.close();
	await gone(j.pid);
});
await scenario("ownership: veto keeps jobs; new, resume/switch, fork, quit reap and discard records", async (b) => {
	const p = rpc(b);
	const old = (await p.request("get_state")).sessionFile;
	let j = await start(p, commands.quiet);
	writeFileSync(join(b.root, "veto"), "");
	assert.equal((await p.request("new_session")).cancelled, true);
	assert.equal((await read(p, j.id)).state, "running");
	rmSync(join(b.root, "veto"));
	assert.equal((await p.request("new_session")).cancelled, false);
	await gone(j.pid);
	assert.deepEqual(await p.call({ action: "list" }), []);
	j = await start(p, commands.quiet);
	assert.equal((await p.request("switch_session", { sessionPath: old })).cancelled, false);
	await gone(j.pid);
	assert.deepEqual(await p.call({ action: "list" }), []);
	j = await start(p, commands.quiet);
	const forks = await p.request("get_fork_messages");
	assert.equal((await p.request("fork", { entryId: forks.messages.at(-1).entryId })).cancelled, false);
	await gone(j.pid);
	assert.deepEqual(await p.call({ action: "list" }), []);
	j = await start(p, commands.quiet);
	await p.close();
	await gone(j.pid);
	assert.equal(events(p).length, 0);
});
await scenario("ownership: /new ends a suspended helper's group within 10s", async (b) => {
	const p = rpc(b), j = await start(p, commands.group, { wake: "none" });
	const group = ownedGroup((await read(p, j.id)).text, p.pid);
	try {
		group.host.signal("SIGSTOP");
		const rescue = setTimeout(() => group.host.signal("SIGCONT"), 11000);
		try {
			const began = Date.now();
			assert.equal((await p.request("new_session")).cancelled, false);
			assert.ok(Date.now() - began < 10000, "/new returned without helper executing");
		} finally { clearTimeout(rescue); }
		await expectEmptyGroup(group.host.group);
		assert.deepEqual(await p.call({ action: "list" }), []);
		await p.close();
	} finally { await group.cleanup(); }
});
await scenario("removed during reload: bounded orphan handoff cleans the group and logs", async (b) => {
	writeFileSync(
		join(b.root, "reload-wrapper.ts"),
		`import shells from ${JSON.stringify(join(repo, "extensions/shells.ts"))};\nimport {existsSync} from 'node:fs'; export default pi=>{if(!existsSync(${JSON.stringify(join(b.root, "removed"))}))shells(pi);};`,
	);
	const p = rpc(b, { wrapper: true });
	const j = await start(p, commands.tree);
	const child = Number((await read(p, j.id)).text);
	assert.ok(child > 1);
	writeFileSync(join(b.root, "removed"), "");
	await p.prompt("/probe-reload");
	await gone(j.pid);
	await gone(child);
	await until(() => !readdirSync(b.tmp).some((f) => f.startsWith("pi-shells-")), "expired logs deleted");
	await p.close();
});
await scenario("compaction holds two command exits through the public window, then wakes once (slow handler first)", async (b) => {
	const p = rpc(b, { probeFirst: true });
	await start(p, commands.gate, { name: "compact-a" });
	await start(p, commands.gate, { name: "compact-b" });
	const m = p.mark(),
		compact = p.request("compact", { customInstructions: "shell-test" });
	compact.catch(() => {}); // retain rejection for the await below if a broken implementation interrupts it
	await until(() => b.events().some((e) => e.event === "compacting"), "compaction hook");
	b.gate("release");
	await p.wait(() => status(p, m).some((s) => s.statusText === undefined), "job ended while compacting");
	assert.equal(events(p, m).length, 0);
	assert.equal(starts(b), 0);
	await compact;
	const combined = await wake(p, m, /compact-a .*exited/);
	assert.match(combined.message.content, /compact-b .*exited/);
	const during = p.records.slice(m, p.records.indexOf(combined));
	const compactEnd = during.findIndex((r) => r.type === "compaction_end");
	assert.ok(compactEnd >= 0 && during.findIndex((r) => r.type === "agent_start") > compactEnd);
	assert.equal(events(p, m).length, 1);
	assert.equal(starts(b), 1);
	await p.close();
});
await scenario("cancelled compaction releases a held exit through session_compact_failed", async (b) => {
	const p = rpc(b);
	await start(p, commands.gate, { name: "cancelled" });
	const mark = p.mark();
	const cancelled = assert.rejects(p.request("compact", { customInstructions: "shell-test-cancel" }), /cancelled/i);
	await until(() => b.events().some((e) => e.event === "compacting"), "compaction hook");
	b.gate("release");
	await p.wait(() => status(p, mark).some((s) => s.statusText === undefined), "job ended before cancellation");
	assert.equal(events(p, mark).length, 0);
	await cancelled;
	await wake(p, mark, /cancelled .*exited/);
	assert.equal(starts(b), 1);
	await p.close();
});
await scenario("interrupted turn: manual compaction's indistinguishable abort takes the safe append-only path", async (b) => {
	const p = rpc(b);
	await start(p, commands.gate, { name: "interrupted" });
	await p.prompt("hold turn");
	await until(() => b.events().some((e) => e.event === "holding"), "turn in progress");
	const mark = p.mark(),
		compact = p.request("compact", { customInstructions: "shell-test" });
	await until(() => b.events().some((e) => e.event === "compacting"), "compaction hook");
	b.gate("release");
	await p.wait(() => status(p, mark).some((s) => s.statusText === undefined), "exit during compaction");
	assert.equal(events(p, mark).length, 0);
	await compact;
	await wake(p, mark, /interrupted .*exited/);
	assert.equal(starts(b), 0);
	await p.close();
});
await scenario("abort: append exit without a turn until the next owner prompt", async (b) => {
	const p = rpc(b);
	const j = await start(p, commands.gate, { name: "held" });
	await p.prompt("hold turn");
	await until(() => b.events().some((e) => e.event === "holding"), "busy");
	const m = p.mark();
	await p.request("abort");
	assert.equal((await p.settled(m)).aborted, true);
	assert.ok(existsSync(`/proc/${j.pid}`));
	const ext = p.mark();
	await p.prompt("/probe-extension-prompt");
	await p.settled(ext);
	const mark = p.mark();
	b.gate("release");
	await wake(p, mark, /held .*exited/);
	await delay(150);
	assert.equal(starts(b), 0);
	assert.ok(!p.records.slice(mark).some((r) => r.type === "agent_start"));
	b.reset("release");
	await start(p, commands.gate, { name: "allowed" });
	b.gate("release");
	await wake(p, mark, /allowed .*exited/);
	assert.equal(starts(b), 1);
	await p.close();
});
await scenario("budget: a model rearming failed jobs is bounded; only attributed owner prompts rearm", async (b) => {
	const p = rpc(b);
	await start(p, commands.retry, { name: "budget-retry" });
	await p.wait(() => events(p).length >= 3, "restarted twice then appended its third exit");
	await delay(300);
	assert.equal(starts(b), 2, "injected two-turn limit across replacement jobs");
	assert.equal(events(p).length, 3);
	assert.match(events(p).at(-1).message.content, /budget/i);
	await p.prompt("/probe-reload");
	const noOwner = async (name, turns) => {
		const mark = p.mark(), before = starts(b);
		await p.prompt(`/probe-extension-prompt job ${JSON.stringify({ action: "start", name, command: commands.retry })}`);
		const r = await wake(p, mark, new RegExp(`${name} .*exited`));
		await waitIdle(p);
		assert.equal(starts(b) - before, turns, name);
		return r.message.content;
	};
	const commandTurn = async (cmd) => {
		const mark = p.mark();
		await p.prompt(cmd);
		await p.settled(mark);
	};
	await commandTurn("/probe-completion");
	await commandTurn("/probe-remote different-session");
	assert.doesNotMatch(await noOwner("still-exhausted", 0), /budget/i, "exhaustion reported only once");
	await commandTurn("/probe-remote");
	await noOwner("remote-reset", 1);
	await noOwner("second-credit", 1);
	assert.match(await noOwner("exhausted-again", 0), /budget/i);
	const mark = p.mark();
	await p.prompt("/probe-extension-prompt hold turn");
	await until(() => b.events().some((e) => e.event === "holding"), "extension-origin run");
	await p.request("steer", { message: "owner steer" });
	b.gate("turn-release");
	await p.settled(mark);
	await noOwner("queued-owner-reset", 1);
	await p.close();
});
await scenario("foreground bash: `!`/`!!` and a model call moved by /shells bg; timeout hand-over wakes with done; session order", async (b) => {
	const p = rpc(b, { probeFirst: true });
	await p.prompt("/probe-tools");
	const tool = JSON.parse(readFileSync(join(b.root, "bash-tool")));
	assert.notEqual(tool.source, "builtin");
	assert.match(tool.description, /^Execute a bash command .* A running command can be moved to the background by the user or when its timeout is reached; the result then says so and names its shell_job id\.$/);
	const userBash = async (excludeFromContext) => {
		const seen = b.events().filter((e) => e.event === "user_bash").length;
		const ran = p.request("bash", { command: foreground.gate, excludeFromContext });
		await until(() => b.events().filter((e) => e.event === "user_bash").length > seen, "user_bash after a handler that returned nothing");
		await delay(200);
		await p.prompt("/shells bg");
		return ran;
	};
	// The owner's `!command`: its exit is shown and recorded but starts no turn.
	let m = p.mark();
	const bang = await userBash(false);
	assert.equal(bang.output, "before\n[moved to the background as shell job s1]\n");
	assert.equal(bang.exitCode, undefined);
	assert.equal(bang.cancelled, false);
	b.gate("fg-release");
	assert.match((await wake(p, m, /echo \(s1\) exited \(0\)/)).message.content, /before\nafter/);
	await delay(300);
	assert.equal(starts(b), 0);
	assert.ok(!p.records.slice(m).some((r) => r.type === "agent_start"));
	b.reset("fg-release");
	// `!!command` ends silently.
	m = p.mark();
	assert.match((await userBash(true)).output, /shell job s2\]\n$/);
	b.gate("fg-release");
	await p.wait(() => status(p, m).some((s) => s.statusText === undefined), "s2 ended");
	await delay(300);
	assert.equal(events(p, m).length, 0);
	b.reset("fg-release");
	const bashEnd = (mark, label, ms) =>
		p.wait(() => p.records.slice(mark).find((r) => r.type === "tool_execution_end" && r.toolName === "bash"), label, ms);
	// A model call handed over by /shells bg (what Ctrl+B does in the terminal).
	m = p.mark();
	await p.prompt(`bash ${JSON.stringify({ command: foreground.gate })}`);
	await p.wait(() => p.records.slice(m).some((r) => r.type === "tool_execution_start" && r.toolName === "bash"), "bash running");
	await delay(200);
	await p.prompt("/shells bg");
	const moved = await bashEnd(m, "bash result");
	assert.equal(moved.isError, false);
	assert.match(
		moved.result.content[0].text,
		/^before\n\n\nCommand was moved to the background by the user after \ds and is still running as shell job s3\. You will get a shell-event message when it ends; don't sleep or poll\. shell_job read id s3 shows its output\.$/,
	);
	assert.deepEqual(moved.result.details, { background: { id: "s3", reason: "user" } });
	await p.settled(m);
	assert.equal((await read(p, "s3")).text, "before");
	m = p.mark();
	b.gate("fg-release");
	await wake(p, m, /echo \(s3\) exited \(0\)/);
	await p.settled(m);
	assert.equal(starts(b), 1, "a model call's exit wakes the model");
	// The call's own timeout: no key.
	m = p.mark();
	await p.prompt(`bash ${JSON.stringify({ command: foreground.sleep, timeout: 2 })}`);
	const timed = await bashEnd(m, "timeout result", 8000);
	assert.equal(timed.isError, false);
	assert.equal(
		timed.result.content[0].text,
		"Command did not complete within its 2s timeout and was moved to the background as shell job s4. You will get a shell-event message when it ends; don't sleep or poll. shell_job read id s4 shows its output.",
	);
	await p.settled(m);
	assert.deepEqual((await p.call({ action: "list" })).find((j) => j.id === "s4")?.state, "running");
	m = p.mark();
	const done = await p.wait(() => events(p, m).find((r) => /sleep \(s4\) exited \(0\)/.test(r.message.content)), "s4 done", 40000);
	assert.match(done.message.content, /\ndone$/);
	await p.settled(m);
	const { sessionFile } = await p.request("get_state");
	const entries = readFileSync(sessionFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	const callAt = entries.findIndex((e) => e.message?.role === "assistant" && e.message.content.some((c) => c.type === "toolCall" && c.arguments?.timeout === 2));
	const callId = entries[callAt].message.content.find((c) => c.type === "toolCall").id;
	const resultAt = entries.findIndex((e) => e.message?.role === "toolResult" && e.message.toolCallId === callId);
	const eventAt = entries.findIndex((e) => e.type === "custom_message" && e.customType === "shell-event" && e.content.includes("(s4)"));
	assert.ok(callAt >= 0 && callAt < resultAt && resultAt < eventAt, `order ${callAt} ${resultAt} ${eventAt}`);
	assert.equal(entries[resultAt].message.isError, false);
	assert.deepEqual(entries[resultAt].message.details, { background: { id: "s4", reason: "timeout" } });
	assert.ok(entries.slice(eventAt + 1).some((e) => e.message?.role === "assistant"), "the wake started a turn");
	await p.close();
});
await scenario("TUI: Ctrl+B idle is cursor-left; hint; Ctrl+B hands over a model call and a `!command`", foregroundTuiScenario);
await scenario("child RPC and print have no registered shell_job and keep the stock bash", async (b) => {
	const p = rpc(b, { childMode: true });
	await p.prompt("/probe-tools");
	assert.ok(!JSON.parse(readFileSync(join(b.root, "tools"))).includes("shell_job"));
	assert.equal(JSON.parse(readFileSync(join(b.root, "bash-tool"))).source, "builtin");
	await p.close();
	rmSync(join(b.root, "tools"));
	rmSync(join(b.root, "bash-tool"));
	const c = b.launch(["-p", "/probe-tools"]);
	c.stdout.resume();
	c.stderr.resume();
	c.stdin.end();
	await until(() => c.exitCode !== null, "print exit");
	assert.equal(c.exitCode, 0);
	assert.ok(!JSON.parse(readFileSync(join(b.root, "tools"))).includes("shell_job"));
	const bash = JSON.parse(readFileSync(join(b.root, "bash-tool")));
	assert.equal(bash.source, "builtin");
	assert.doesNotMatch(bash.description, /background/);
});
await scenario("TUI: Droid footer, transcript, /shells overlay and real Esc", tuiScenario);
if (!process.argv.includes("--offline-only"))
	await scenario("live proxy model uses shell_job start/read/stop", async (b) => {
		let config = {};
		try {
			config = JSON.parse(readFileSync(join(homedir(), ".pi/agent/cliproxy.json"), "utf8"));
		} catch {}
		const baseUrl = (process.env.CLIPROXY_BASE_URL || config.baseUrl || "").replace(/\/(?:v1\/?)?$/, "");
		const apiKey = process.env.CLIPROXY_API_KEY || config.apiKey;
		assert.ok(baseUrl && apiKey, "owner proxy config or CLIPROXY_BASE_URL and CLIPROXY_API_KEY required");
		writeFileSync(
			join(b.agent, "models.json"),
			JSON.stringify({
				providers: {
					cliproxy: {
						baseUrl,
						apiKey,
						api: "anthropic-messages",
						models: [{ id: liveModel.split("/")[1], maxTokens: 512, contextWindow: 200000 }],
					},
				},
			}),
			{ mode: 0o600 },
		);
		const p = rpc(b, { model: liveModel });
		const mark = p.mark();
		await p.prompt(
			`Use only shell_job. First start exactly this command: ${commands.live} (wake none). Next call shell_job action read on the returned id to retrieve its output. Only after that result, call shell_job action stop on that id. Reply ok.`,
		);
		await p.settled(mark, 90000);
		const tool = p.records
			.slice(mark)
			.filter((r) => r.type === "tool_execution_end" && r.toolName === "shell_job" && !r.isError)
			.map((r) => JSON.parse(r.result.content[0].text));
		assert.ok(tool.some((t) => t.id === "s1" && t.pid));
		assert.ok(tool.some((t) => t.text === "live-ready" && t.state === "running"));
		assert.ok(tool.some((t) => t.state === "killed"));
		await p.close();
	});
assert.ok(count, "no scenario matched");
console.log(`${count} shells end-to-end scenarios passed; no sandbox processes or directories left.`);
