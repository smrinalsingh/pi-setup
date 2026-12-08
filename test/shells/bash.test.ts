// lib/shells/bash.ts against pi's real built-in bash tool and local shell backend.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { piCodingAgent } from "./pi-modules.ts";
import { FakeClock } from "./fake-clock.ts";

const pi = await import(piCodingAgent);
const { BACKGROUND_SENTENCE, ForegroundExec, backgroundableBash, shellPathSetting, userBashOperations } = await import("../../lib/shells/bash.ts");
const { ShellSession } = await import("../../lib/shells/runner.ts");
const { Binding } = await import("../../lib/shells/registry.ts");
const { statusText } = await import("../../lib/shells/jobs.ts");
const { ctrlBTakesKey, isCtrlBPress } = await import("../../lib/shells/focus.ts");
type Session = InstanceType<typeof ShellSession>;
type Notice = { title: string; lines: string[]; noTurn?: boolean };

const dir = mkdtempSync(join(tmpdir(), "shells-bash-"));
const created: string[] = [];
after(() => {
	rmSync(dir, { recursive: true, force: true });
	for (const file of created) rmSync(file, { force: true });
});
const ctx = { cwd: dir, sessionManager: { getSessionId: () => "bash-test", getSessionFile: () => undefined } };
const settings = { getSettings: () => ({}) };
const launch = { shell: "/bin/bash", args: ["-c"], cwd: dir, env: { PATH: "/usr/bin:/bin" } };
let calls = 0;
async function until<T>(check: () => T, label = "condition"): Promise<NonNullable<T>> {
	for (let i = 0; i < 400; i++) {
		const value = check();
		if (value) return value;
		await delay(20);
	}
	assert.fail(`timed out: ${label}`);
}
function newSession(c?: InstanceType<typeof FakeClock>) {
	const session = new ShellSession(c),
		notices: Notice[] = [];
	session.wakes.bind((n: Notice[]) => notices.push(...n));
	return { session, notices };
}
const stock = (command: string, extra: object = {}, signal?: AbortSignal) =>
	pi.createBashToolDefinition(dir).execute(`stock-${++calls}`, { command, ...extra }, signal, undefined, ctx);
const wrapped = (session: Session | undefined, command: string, extra: object = {}, signal?: AbortSignal, id = `call-${++calls}`, topLevel = true, s: object = settings) =>
	backgroundableBash(s as typeof settings, () => session, () => topLevel).execute(id, { command, ...extra }, signal, undefined, ctx);
/** The adopted job's log file in this process's shells directory. */
function logOf(id: string) {
	const dirs = readdirSync(tmpdir()).filter((p) => p.startsWith(`pi-shells-${process.pid}-`) && existsSync(join(tmpdir(), p, `${id}.log`)));
	assert.equal(dirs.length, 1, `one log for ${id}`);
	return join(tmpdir(), dirs[0], `${id}.log`);
}
/** Results equal up to the wall time and the random name of a full-output file. */
function comparable(result: any) {
	const text = JSON.stringify(result).replace(/pi-bash-[0-9a-f]+\.log/g, "pi-bash-X.log");
	const value = JSON.parse(text);
	if (value.structuredContent) value.structuredContent.wall_time_seconds = 0;
	return value;
}
const failure = (p: Promise<unknown>) =>
	p.then(
		() => assert.fail("expected an error"),
		(e: Error) => e.message,
	);
const gate = (name: string) => `echo before; while [ ! -e ${name} ]; do sleep .03; done; echo after`;
const release = (name: string) => writeFileSync(join(dir, name), "");

test("bash: an ordinary call gives the built-in's result: output, exit 2, 2000+ lines with its file", async () => {
	const { session } = newSession();
	try {
		for (const command of ["printf 'a\\nb\\n'", "echo out; echo err >&2; exit 2", "true", "printf 'no newline'", "seq 1 3000"]) {
			const a = await stock(command),
				b = await wrapped(session, command);
			assert.deepEqual(comparable(b), comparable(a), command);
			const files = [a, b].map((r: any) => r.details?.fullOutputPath).filter(Boolean);
			created.push(...files);
			if (command.startsWith("seq")) {
				assert.equal(files.length, 2);
				assert.equal(readFileSync(files[1], "utf8"), readFileSync(files[0], "utf8"));
				assert.match(b.content[0].text, /\[Showing lines 1001-3000 of 3000\. Full output: /);
			}
		}
		assert.deepEqual(session.view.list(), [], "an attached call never becomes a job");
		assert.equal(session.attachedSince(), undefined);
	} finally {
		await session.close();
	}
});

test("bash: Esc aborts as stock; a refused hand-over at the deadline is stock's timeout", async () => {
	const { session } = newSession();
	try {
		const aborted = async (run: (signal: AbortSignal) => Promise<unknown>) => {
			const controller = new AbortController(),
				name = `abort-${++calls}`;
			const done = failure(run(controller.signal));
			await until(() => existsSync(join(dir, name)), "command started");
			controller.abort();
			return done;
		};
		const command = (name: string) => `echo started; touch ${name}; sleep 30`;
		assert.equal(await aborted((s) => stock(command(`abort-${calls}`), {}, s)), "started\n\n\nCommand aborted");
		assert.equal(await aborted((s) => wrapped(session, command(`abort-${calls}`), {}, s)), "started\n\n\nCommand aborted");
		for (let i = 0; i < 8; i++) await session.start({ command: "sleep 60", wake: "none" }, launch);
		const timedOut = "echo t; sleep 5";
		const expected = await failure(stock(timedOut, { timeout: 1 }));
		assert.equal(expected, "t\n\n\nCommand timed out after 1 seconds");
		assert.equal(await failure(wrapped(session, timedOut, { timeout: 1 })), expected);
		assert.equal(await failure(wrapped(session, "true", { timeout: -1 })), await failure(stock("true", { timeout: -1 })));
		assert.equal(session.view.list().length, 8);
	} finally {
		await session.close();
	}
});

test("bash: hand-over by the user: result, details, structuredContent; the job has output from both sides and an exit wake", async () => {
	const { session, notices } = newSession();
	try {
		const call = wrapped(session, `${gate("go-user")}; exit 3`);
		await until(() => session.view.foreground()[0]?.lastLine === "before", "attached output");
		assert.deepEqual(session.view.list(), []);
		assert.equal(statusText(session.view.list()), undefined);
		assert.deepEqual(session.backgroundAll(), { moved: ["s1"], refused: [] });
		const result: any = await call;
		assert.equal(
			result.content[0].text,
			"before\n\n\nCommand was moved to the background by the user after 0s and is still running as shell job s1. You will get a shell-event message when it ends; don't sleep or poll. shell_job read id s1 shows its output.",
		);
		assert.equal(result.isError, undefined);
		assert.deepEqual(result.details, { background: { id: "s1", reason: "user" } });
		assert.deepEqual({ ...result.structuredContent, wall_time_seconds: 0 }, {
			output: "before\n",
			truncated: false,
			exit_code: -1,
			wall_time_seconds: 0,
			background: { id: "s1", reason: "user" },
		});
		assert.equal(session.view.list()[0].state, "running");
		assert.equal(statusText(session.view.list()), "1 shell");
		release("go-user");
		await until(() => session.view.list()[0].state !== "running", "adopted job ends");
		const [job] = session.view.list();
		assert.deepEqual([job.state, job.exit, job.name, job.lastLine], ["exited", 3, "echo", "after"]);
		assert.equal(session.view.read("s1").text, "before\nafter");
		assert.equal(readFileSync(logOf("s1"), "utf8"), "before\nafter\n");
		await until(() => notices.length, "exit wake");
		assert.match(notices[0].title, /^echo \(s1\) exited \(3\) after \d+s$/);
		assert.deepEqual(notices[0].lines, ["before", "after"]);
		assert.equal(notices[0].noTurn, undefined);
	} finally {
		await session.close();
	}
});

test("bash: hand-over at the timeout is not an error and names the job", async () => {
	const { session, notices } = newSession();
	try {
		const result: any = await wrapped(session, "echo x; sleep 1; echo y", { timeout: 0.3 });
		assert.equal(
			result.content[0].text,
			"x\n\n\nCommand did not complete within its 0.3s timeout and was moved to the background as shell job s1. You will get a shell-event message when it ends; don't sleep or poll. shell_job read id s1 shows its output.",
		);
		assert.equal(result.isError, undefined);
		assert.deepEqual(result.details.background, { id: "s1", reason: "timeout" });
		await until(() => notices.length, "exit wake");
		assert.deepEqual(session.view.list()[0].exit, 0);
		assert.deepEqual(notices[0].lines, ["x", "y"]);
		// No output before the deadline: the status alone, as stock reports a timeout.
		const quiet: any = await wrapped(session, "sleep 1", { timeout: 0.2 });
		assert.match(quiet.content[0].text, /^Command did not complete within its 0\.2s timeout and was moved to the background as shell job s2\./);
	} finally {
		await session.close();
	}
});

test("bash: timeout hand-over runs on the session clock", async () => {
	const c = new FakeClock(),
		{ session } = newSession(c);
	try {
		const foreground = new ForegroundExec(session, pi.createLocalBashOperations().exec, { command: "sleep 30", call: "x", wake: "exit" }, false, c);
		const call = pi.createBashToolDefinition(dir, { operations: foreground.operations }).execute("x", { command: "sleep 30", timeout: 600 }, undefined, undefined, ctx);
		await until(() => session.attachedSince() !== undefined);
		c.tick(600_000);
		const result: any = foreground.finish(await call, 600);
		assert.match(result.content[0].text, /^Command did not complete within its 600s timeout/);
		const stopped = await session.view.stop("s1");
		assert.deepEqual(stopped, { state: "killed" });
	} finally {
		await session.close();
	}
});

test("bash: stop of an adopted job and session shutdown kill it at once", async () => {
	const { session, notices } = newSession();
	const handed = async (name: string) => {
		const call = wrapped(session, `echo $$; exec sleep 30`);
		const pid = Number(await until(() => session.view.foreground().at(-1)?.lastLine, name));
		session.backgroundAll();
		await call;
		return pid;
	};
	const first = await handed("first");
	assert.deepEqual(await session.view.stop("s1"), { state: "killed" });
	assert.ok(!existsSync(`/proc/${first}`));
	assert.equal(session.view.list()[0].exit, "SIGKILL");
	const second = await handed("second");
	await session.close();
	assert.ok(!existsSync(`/proc/${second}`));
	assert.equal(notices.length, 0, "stop and shutdown send nothing");
});

test("bash: the limit refuses a hand-over; the command stays attached and ends as stock", async () => {
	const { session } = newSession();
	try {
		for (let i = 0; i < 8; i++) await session.start({ command: "sleep 60", wake: "none" }, launch);
		const call = wrapped(session, gate("go-limit"));
		await until(() => session.view.foreground()[0]?.lastLine === "before");
		const { moved, refused } = session.backgroundAll();
		assert.deepEqual(moved, []);
		assert.match(refused[0], /^8 shells already running: s8 sleep, .*s1 sleep$/);
		const id = session.view.assignId(session.view.foreground()[0].toolCallId);
		assert.equal((session.view.background(id) as { code?: string }).code, "limit", "a refusal Pi Remote can map without reading prose");
		release("go-limit");
		assert.deepEqual(comparable(await call), comparable(await stock("echo before; echo after")));
		assert.equal(session.view.list().length, 8);
	} finally {
		await session.close();
	}
});

test("bash: an attached command is outside list, status and limit", async () => {
	const { session } = newSession();
	try {
		const call = wrapped(session, gate("go-outside"));
		await until(() => session.attachedSince() !== undefined);
		for (let i = 0; i < 8; i++) await session.start({ command: "sleep 60", wake: "none" }, launch);
		assert.equal(session.view.list().length, 8);
		assert.equal(statusText(session.view.list()), "8 shells");
		release("go-outside");
		assert.equal((await call).content[0].text, "before\nafter\n");
	} finally {
		await session.close();
	}
});

test("bash: a handed-over `!command` wakes without a turn; `!!command` ends silently", async () => {
	const { session } = newSession();
	const delivered: [Notice[], boolean][] = [];
	const binding = new Binding(session, { limit: 50, used: 0, warned: false });
	binding.bind((n: Notice[], trigger: boolean) => delivered.push([n, trigger]), () => true);
	try {
		for (const excludeFromContext of [false, true]) {
			const name = `go-user-bash-${excludeFromContext}`;
			let output = "";
			const ops = userBashOperations(settings, session, { command: gate(name), excludeFromContext });
			const run = ops.exec(gate(name), dir, { onData: (b: Buffer) => (output += b) });
			await until(() => output === "before\n");
			const { moved } = session.backgroundAll();
			assert.deepEqual(await run, { exitCode: null });
			assert.equal(output, `before\n[moved to the background as shell job ${moved[0]}]\n`);
			release(name);
			await until(() => session.view.list().find((j) => j.id === moved[0])?.state === "exited");
		}
		await delay(50);
		assert.equal(delivered.length, 1, "`!!` sends nothing");
		const [[notices, trigger]] = delivered;
		assert.equal(trigger, false);
		assert.equal(notices[0].noTurn, true);
		assert.match(notices[0].title, /^echo \(s1\) exited \(0\)/);
	} finally {
		binding.bind();
		await session.close();
	}
});

test("bash: a `cmd &` child survives an attached call exactly as with stock pi", async () => {
	const { session } = newSession();
	try {
		const command = (file: string) => `(sleep 0.3; echo late > ${file}) >/dev/null 2>&1 & echo started`;
		assert.equal((await stock(command("late-stock"))).content[0].text, "started\n");
		assert.equal((await wrapped(session, command("late-wrapped"))).content[0].text, "started\n");
		await until(() => existsSync(join(dir, "late-stock")) && existsSync(join(dir, "late-wrapped")), "both children wrote");
	} finally {
		await session.close();
	}
});

test("bash: the view for Pi Remote: foreground list, id on demand, read, stop and background", async () => {
	const { session, notices } = newSession();
	try {
		const changes: number[] = [];
		const off = session.view.subscribe(() => changes.push(session.view.foreground().length));
		const call = wrapped(session, gate("go-view"), {}, undefined, "call-view");
		await until(() => session.view.foreground()[0]?.lastLine === "before");
		const [info] = session.view.foreground();
		assert.deepEqual({ ...info, startedAt: 0 }, { toolCallId: "call-view", command: gate("go-view"), startedAt: 0, id: undefined, lastLine: "before" });
		assert.equal(session.view.assignId("call-view"), "s1");
		assert.equal(session.view.assignId("call-view"), "s1");
		assert.equal(session.view.foreground()[0].id, "s1");
		assert.deepEqual(session.view.read("s1"), { state: "running", exit: null, text: "before", cursor: 7, dropped: false });
		assert.deepEqual(session.view.list(), []);
		assert.deepEqual(await session.view.stop("s1"), { state: "killed" });
		assert.equal(await failure(call), "before\n\n\nCommand stopped by the user");
		const next = wrapped(session, gate("go-view2"), {}, undefined, "call-view2");
		await until(() => session.view.foreground()[0]?.lastLine === "before");
		const id = session.view.assignId("call-view2");
		assert.equal(id, "s2");
		assert.deepEqual(session.view.background(id), { state: "running" });
		assert.match((await next as any).content[0].text, /by the user after 0s and is still running as shell job s2\./);
		assert.deepEqual(session.view.background(id), { state: "running" });
		assert.throws(() => session.view.assignId("call-view"), /No foreground command for tool call call-view/);
		release("go-view2");
		await until(() => notices.length);
		assert.ok(changes.length >= 4);
		off();
	} finally {
		await session.close();
	}
});

test("bash: the override is the built-in definition plus one sentence", () => {
	const builtIn = pi.createBashToolDefinition(dir),
		override = backgroundableBash(settings, () => undefined, () => true);
	for (const key of ["name", "label", "parameters", "outputSchema", "promptSnippet", "promptGuidelines", "constrainedSampling"])
		assert.deepEqual((override as any)[key], (builtIn as any)[key], key);
	assert.equal(typeof override.renderCall, "function");
	assert.equal(typeof override.renderResult, "function");
	assert.equal(override.description, `${builtIn.description} ${BACKGROUND_SENTENCE}`);
});

test("focus: Ctrl+B only with no overlay up and an editor-shaped component focused; overlays only if pi-tui has no focus getter", () => {
	const editor = { render() {}, handleInput() {}, getText() {}, setText() {} };
	const dialog = { render() {}, handleInput() {} };
	assert.equal(ctrlBTakesKey({ getFocusedComponent: () => editor, hasOverlay: () => false }), true);
	// An editor-shaped dialog in an overlay (ctx.ui.custom(() => new Editor(...), {overlay: true})) keeps the key.
	assert.equal(ctrlBTakesKey({ getFocusedComponent: () => editor, hasOverlay: () => true }), false);
	assert.equal(ctrlBTakesKey({ getFocusedComponent: () => editor }), false, "no overlay query: not taken");
	assert.equal(ctrlBTakesKey({ getFocusedComponent: () => dialog, hasOverlay: () => false }), false);
	assert.equal(ctrlBTakesKey({ getFocusedComponent: () => null, hasOverlay: () => false }), false);
	assert.equal(ctrlBTakesKey({ hasOverlay: () => false }), true);
	assert.equal(ctrlBTakesKey({ hasOverlay: () => true }), false);
	assert.equal(ctrlBTakesKey(undefined), false);
});

test("focus: a Kitty key-release report of Ctrl+B is not a press", () => {
	for (const press of ["\x02", "\x1b[98;5u", "\x1b[98;5:1u"]) assert.equal(isCtrlBPress(press), true, JSON.stringify(press));
	assert.equal(isCtrlBPress("\x1b[98;5:3u"), false);
	assert.equal(isCtrlBPress("\x1b[98;5:2u"), true, "a repeat is still a press");
});

test("bash: shellPath is normalised as pi does, for the model's bash and `!command`", async () => {
	assert.equal(shellPathSetting({ getSettings: () => ({ shellPath: "~/bin/bash" }) }), join(homedir(), "bin/bash"));
	assert.equal(shellPathSetting({ getSettings: () => ({ shellPath: "~" }) }), homedir());
	assert.equal(shellPathSetting({ getSettings: () => ({ shellPath: "/bin/bash" }) }), "/bin/bash");
	assert.equal(shellPathSetting({ getSettings: () => ({}) }), undefined);
	const url = { getSettings: () => ({ shellPath: "file:///bin/bash" }) };
	const { session } = newSession();
	try {
		const result: any = await wrapped(session, "echo ok", {}, undefined, undefined, true, url);
		assert.equal(result.content[0].text, "ok\n");
		let output = "";
		const ops = userBashOperations(url, session, { command: "echo ok", excludeFromContext: false });
		assert.deepEqual(await ops.exec("echo ok", dir, { onData: (b: Buffer) => (output += b) }), { exitCode: 0 });
		assert.equal(output, "ok\n");
	} finally {
		await session.close();
	}
});

test("bash: after Esc nothing hands the command over (key, panel, deadline) and a Stop keeps `Command aborted`", async () => {
	const c = new FakeClock(),
		{ session, notices } = newSession(c);
	try {
		const controller = new AbortController();
		const foreground = new ForegroundExec(session, pi.createLocalBashOperations().exec, { command: "sleep 30", call: "esc", wake: "exit" }, false, c);
		const call = failure(
			pi.createBashToolDefinition(dir, { operations: foreground.operations }).execute("esc", { command: "echo started; sleep 30", timeout: 600 }, controller.signal, undefined, ctx),
		);
		await until(() => session.view.foreground()[0]?.lastLine === "started", "attached");
		const id = session.view.assignId("esc");
		controller.abort();
		// Synchronously after the abort, before pi's exec has settled.
		assert.deepEqual(session.backgroundAll(), { moved: [], refused: [] });
		assert.equal((session.view.background(id) as { code?: string }).code, "stopping");
		c.tick(600_000);
		const stopped = session.view.stop(id);
		assert.equal(await call, "started\n\n\nCommand aborted");
		assert.deepEqual(await stopped, { state: "killed" });
		assert.deepEqual(session.view.list(), []);
		assert.equal(foreground.handOver, undefined);
		// A signal already aborted at the start: no deadline, no hand-over.
		const early = new AbortController();
		early.abort();
		const before = new ForegroundExec(session, pi.createLocalBashOperations().exec, { command: "sleep 30", wake: "exit" }, false, c);
		const run = failure(before.operations.exec("sleep 30", dir, { onData: () => {}, signal: early.signal, timeout: 1 }));
		assert.deepEqual(session.backgroundAll(), { moved: [], refused: [] });
		c.tick(1000);
		assert.equal(await run, "aborted");
		assert.equal(c.timers.size, 0);
		await delay(50);
		assert.equal(notices.length, 0);
	} finally {
		await session.close();
	}
});

test("bash: a nested call (codemode) can be handed over but is not offered to Pi Remote; a top-level job keeps its call", async () => {
	const { session } = newSession();
	try {
		const nested = wrapped(session, gate("go-nested"), {}, undefined, "parent/1", false);
		await until(() => session.attachedSince() !== undefined, "attached");
		assert.deepEqual(session.view.foreground(), []);
		const top = wrapped(session, gate("go-top"), {}, undefined, "toolu_top");
		await until(() => session.view.foreground().length === 1, "top-level attached");
		assert.deepEqual(session.backgroundAll(), { moved: ["s1", "s2"], refused: [] });
		await Promise.all([nested, top]);
		assert.deepEqual([...session.view.calls()], [["s2", "toolu_top"]]);
		assert.ok(session.view.list().every((j) => !("call" in j)), "never in the list the model and /shells read");
		release("go-nested");
		release("go-top");
		await until(() => session.view.list().every((j) => j.state === "exited"), "both end");
		assert.deepEqual([...session.view.calls()], [["s2", "toolu_top"]], "kept while listed");
	} finally {
		await session.close();
	}
});

test("bash: the adopted log holds exactly what the ring stands for: a split UTF-8 character, a held-back long line", async () => {
	const { session } = newSession();
	const control = { release() {}, abort() {} };
	try {
		const euro = session.attach({ command: "euro", wake: "none" }, control)!;
		euro.data(Buffer.from("x\n\xe2", "latin1"));
		euro.background("user");
		euro.data(Buffer.from([0x82, 0xac, 0x0a]));
		euro.end({ exitCode: 0 });
		assert.deepEqual(readFileSync(logOf("s1")), Buffer.from("x\n€\n"));
		assert.equal(session.view.read("s1").text, "x\n€");
		const long = session.attach({ command: "long", wake: "none" }, control)!;
		long.data(Buffer.from("a".repeat(1995)));
		long.background("user");
		long.data(Buffer.from("\n"));
		long.end({ exitCode: 0 });
		assert.equal(readFileSync(logOf("s2"), "utf8"), `${"a".repeat(1995)}\n`);
		assert.equal(session.view.read("s2").text, "a".repeat(1995));
	} finally {
		await session.close();
	}
});

test("bash: a hand-over commits its id and adoption before observers hear of it; a failed log open uses no id", async () => {
	const { session } = newSession();
	const control = { release() {}, abort() {} };
	try {
		const first = await session.start({ command: "sleep 60", wake: "none" }, launch);
		assert.equal(first.id, "s1");
		const blocker = join(logOf("s1"), "..", "s2.log");
		writeFileSync(blocker, "");
		const a = session.attach({ command: "a", call: "toolu_a", wake: "exit" }, control)!;
		let heard = 0;
		const off = session.view.subscribe(() => heard++);
		assert.equal((a.background("user") as { code?: string }).code, "log");
		assert.equal(heard, 0);
		assert.equal(session.view.foreground()[0].id, undefined, "no id consumed");
		off();
		rmSync(blocker);
		for (let i = 0; i < 6; i++) await session.start({ command: "sleep 60", wake: "none" }, launch);
		assert.equal(session.view.list().length, 7);
		// A re-entrant observer that starts a job as soon as it hears of a change: after the commit it finds 8.
		let tried: Promise<unknown> | undefined;
		const offStart = session.view.subscribe(() => {
			offStart();
			tried = session.start({ command: "sleep 60", wake: "none" }, launch).then(
				() => "started",
				(e: Error) => e.message,
			);
		});
		assert.deepEqual(a.background("user"), { state: "running" });
		assert.match(String(await tried), /^8 shells already running/);
		assert.equal(session.view.list().filter((j) => j.state === "running").length, 8);
		a.end({ exitCode: 0 });
	} finally {
		await session.close();
	}
});
