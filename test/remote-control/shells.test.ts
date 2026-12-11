import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test, type TestContext } from "node:test";
import { Shells, shellHoldCount, shellsValue } from "../../lib/remote-control/shells.ts";
import type { JobInfo } from "../../lib/shells/jobs.ts";
import { OutputTail } from "../../lib/shells/output.ts";
import { SHELLS_KEY } from "../../lib/shells/registry.ts";
import type { ForegroundInfo, ShellView } from "../../lib/shells/runner.ts";
import { fakeTimers } from "./subagent-helpers.ts";

const job = (id = "s1", state: JobInfo["state"] = "running"): JobInfo => ({
	id, state, name: "dev", command: "make", wake: "none", exit: null, startedAt: 1, endedAt: null, lastLine: "",
});

function fixture(t: TestContext) {
	const clock = fakeTimers(), bus = new EventEmitter(), changes = new EventEmitter();
	const manager = { id: "session1", getSessionId() { return this.id; } };
	const jobs: JobInfo[] = [];
	const attached: ForegroundInfo[] = [];
	/** The registry's adopted jobs and the top-level calls they came from (ShellView.calls). */
	const adoptedCalls = new Map<string, string>();
	const sent: ReturnType<typeof shellsValue>[] = [];
	const input = { viewers: 0, installed: true, text: "<output>\n\tx", cursor: 14, dropped: false };
	const list = t.mock.fn(() => jobs);
	const read = t.mock.fn<ShellView["read"]>((id, _opts) => {
		const { state, exit } = jobs.find((j) => j.id === id) ?? { state: "running" as const, exit: null };
		const { text, cursor, dropped } = input;
		return { state, exit, text, cursor, dropped };
	});
	const stop = t.mock.fn<ShellView["stop"]>(async () => ({ state: "killed" }));
	const foreground = t.mock.fn(() => attached.map((f) => ({ ...f })));
	let issued = 100;
	const assignId = t.mock.fn((toolCallId: string) => {
		const f = attached.find((a) => a.toolCallId === toolCallId)!;
		if (f.id === undefined) {
			f.id = `s${++issued}`;
			changes.emit("change"); // as the runner announces a new id
		}
		return f.id;
	});
	const background = t.mock.fn<ShellView["background"]>(() => ({ state: "running" }));
	const calls = t.mock.fn(() => new Map(adoptedCalls));
	const view = { list, read, stop, foreground, calls, assignId, background, subscribe: (fn: () => void) => {
		changes.on("change", fn);
		return () => changes.off("change", fn);
	} };
	const global = globalThis as typeof globalThis & { [SHELLS_KEY]?: { get(key: object): Omit<ShellView, 'holdCount'> | undefined } };
	const previous = global[SHELLS_KEY];
	global[SHELLS_KEY] = { get: (key) => input.installed && key === manager ? view : undefined };
	const newReporter = () => new Shells({
		events: { on: (name, fn) => { bus.on(name, fn); return () => bus.off(name, fn); } },
		send: (v) => sent.push(v), viewers: () => input.viewers, timers: clock.timers,
	});
	const reporter = newReporter();
	t.after(() => {
		reporter.stop();
		if (previous) global[SHELLS_KEY] = previous;
		else delete global[SHELLS_KEY];
	});
	return { clock, bus, changes, manager, jobs, attached, adoptedCalls, sent, reporter, newReporter, input, list, read, stop, foreground, calls, assignId, background };
}

test("shellHoldCount includes lost jobs from a pre-update shell view after reload", t => {
	const { manager, jobs, attached } = fixture(t);
	jobs.push(job("s1", "lost"), job("s2"), job("s3", "exited"));
	attached.push({ toolCallId: "foreground", command: "make", startedAt: 0, lastLine: "" });
	assert.equal(shellHoldCount(manager), 3);
});

test("shellsValue projects only §14 fields, with bounded strings, valid IDs and a PID only for lost jobs", () => {
	const line = "界".repeat(199) + "🙂";
	const raw = { ...job(), command: line, name: "n".repeat(41), lastLine: line, pid: 123, privateField: true };
	const lost = { ...job("s2", "lost"), endedAt: 2, exit: "x".repeat(121), wake: "lines" as const, pid: 42 };
	const value = shellsValue([raw, lost, job("s1000000")]);
	assert.deepEqual(value, { jobs: [
		{ ...job(), name: "n".repeat(40), command: "界".repeat(199), lastLine: "界".repeat(199) },
		{ ...lost, exit: "x".repeat(120) },
	] });
	const many = Array.from({ length: 32 }, (_, i) => ({ ...job(`s${i}`, i < 10 ? "running" : "exited"), endedAt: i < 10 ? null : i }));
	assert.deepEqual(shellsValue(many).jobs, [...many.slice(0, 8), ...many.slice(-20)]);
});

test("shells: missing or late view, foreign ready ignored, rebind once even across repeated ready events", (t) => {
	const { clock, bus, changes, manager, jobs, sent, reporter, input, list } = fixture(t);
	input.installed = false;
	reporter.ready(manager, ["shells"]);
	assert.deepEqual(sent, [{ jobs: [] }]);
	input.installed = true;
	jobs.push(job());
	bus.emit("shells:ready", { sessionId: "other" });
	assert.equal(list.mock.callCount(), 0);
	for (let i = 0; i < 2; i++) bus.emit("shells:ready", { sessionId: manager.id });
	assert.equal(changes.listenerCount("change"), 1);
	clock.advance(1000);
	assert.deepEqual(sent[1], { jobs });
	reporter.ready(manager, ["shells"]);
	assert.deepEqual(sent[2], { jobs }, "always replace old state on reattach");
	assert.equal(bus.listenerCount("shells:ready"), 1);
	assert.equal(changes.listenerCount("change"), 1);
});

test("shells: a burst sends the newest list at the one-second deadline, without an unchanged trailing frame", (t) => {
	const { clock, changes, manager, jobs, sent, reporter } = fixture(t);
	reporter.ready(manager, ["shells"]);
	jobs.push(job()); changes.emit("change");
	clock.advance(500);
	jobs[0] = job("s1", "exited"); jobs.push(job("s2")); changes.emit("change");
	clock.advance(499);
	assert.deepEqual(sent, [{ jobs: [] }]);
	clock.advance(1);
	assert.deepEqual(sent[1], { jobs });
	changes.emit("change"); clock.advance(5000);
	assert.equal(sent.length, 2);
});

test("shells: poll only while viewed and running; a returning viewer gets the held last line", (t) => {
	const { clock, changes, manager, jobs, sent, reporter, input, list } = fixture(t);
	jobs.push(job()); reporter.ready(manager, ["shells"]);
	clock.advance(5000);
	assert.equal(list.mock.callCount(), 1);
	jobs[0].lastLine = "one"; changes.emit("change");
	assert.equal(sent.length, 1, "compare ids and states only without viewers");
	input.viewers = 1; reporter.refresh();
	assert.equal(sent.at(-1)!.jobs[0].lastLine, "one");
	jobs[0].lastLine = "two"; clock.advance(1999);
	assert.equal(list.mock.callCount(), 3);
	clock.advance(1);
	assert.equal(sent.at(-1)!.jobs[0].lastLine, "two");
	clock.advance(2000);
	assert.equal(sent.length, 3, "unchanged poll sends nothing");
	input.viewers = 0; reporter.refresh();
	assert.equal(clock.pending(), 0);
	input.viewers = 1; reporter.refresh();
	jobs[0].state = "exited"; changes.emit("change");
	assert.equal(clock.pending(), 0, "no poll for finished jobs");
});

test("shells: detach removes pending timers and both listeners; a hub without the feature gets nothing", async (t) => {
	const { clock, bus, changes, manager, jobs, sent, reporter, input } = fixture(t);
	input.viewers = 1;
	reporter.ready(manager, ["shells"]);
	jobs.push(job()); changes.emit("change");
	assert.equal(clock.pending(), 2);
	reporter.stop();
	reporter.ready(manager, ["subagents"]);
	bus.emit("shells:ready", { sessionId: manager.id });
	changes.emit("change"); reporter.refresh(); clock.advance(5000);
	assert.equal(sent.length, 1);
	assert.equal(clock.pending(), 0);
	assert.equal(bus.listenerCount("shells:ready"), 0);
	assert.equal(changes.listenerCount("change"), 0);
	for (const cmd of ["shell_get", "shell_stop"] as const) {
		await assert.rejects(reporter.command(manager, { t: cmd, job: "s1" }), /not available/);
	}
});

test("shell commands require a live manager and session id, valid job id, and membership in the current registry view", async (t) => {
	const { manager, jobs, reporter, input, read, stop } = fixture(t);
	jobs.push(job()); reporter.ready(manager, ["shells"]);
	for (const cmd of ["shell_get", "shell_stop"] as const) {
		const request = { t: cmd, job: "s1" };
		await assert.rejects(reporter.command({ ...manager }, request), /no longer live/);
		manager.id = "other";
		await assert.rejects(reporter.command(manager, request), /no longer live/);
		manager.id = "session1";
		for (const id of [12, "s1\n", " /s1", "s1000000", ""]) {
			await assert.rejects(reporter.command(manager, { t: cmd, job: id }), /Invalid shell job id/);
		}
		await assert.rejects(reporter.command(manager, { ...request, job: "s123456" }), /Unknown shell/);
		input.installed = false;
		await assert.rejects(reporter.command(manager, request), /Unknown shell/);
		input.installed = true;
	}
	assert.equal(read.mock.callCount() + stop.mock.callCount(), 0);
});

function shellOutput(t: TestContext, capacity?: number) {
	const { manager, jobs, reporter, read } = fixture(t), tail = new OutputTail(capacity);
	jobs.push(job()); reporter.ready(manager, ["shells"]);
	read.mock.mockImplementation((_id, opts) => ({ state: jobs[0].state, exit: jobs[0].exit, ...tail.read(opts) }));
	const get = (cursor: number | null) => reporter.command(manager, { t: "shell_get", job: "s1", cursor });
	return { tail, jobs, get };
}

test("shell_get preserves final and blank line ends and rejoins partial lines at byte cursors", async t => {
	const { tail, get } = shellOutput(t), common = { state: "running", exit: null, dropped: false };
	tail.append("first");
	assert.deepEqual(await get(null), { ...common, text: "first\n", cursor: 6 });
	tail.append("second");
	assert.deepEqual(await get(6), { ...common, text: "second\n", cursor: 13 });
	tail.append(""); tail.partial("界");
	assert.deepEqual(await get(13), { ...common, text: "\n界", cursor: 17 });
	tail.append("界!");
	assert.deepEqual(await get(17), { ...common, text: "!\n", cursor: 19 });
});

test("shell_get numeric final read reaches the end across 650 lines; opening read keeps the last 200", async t => {
	const { jobs, tail, get } = shellOutput(t);
	const lines = Array.from({ length: 650 }, (_, i) => `line ${i}`), text = lines.join("\n") + "\n";
	tail.appendLines(lines); jobs[0].state = "exited"; jobs[0].exit = 0;
	const common = { state: "exited", exit: 0, cursor: Buffer.byteLength(text), dropped: false };
	assert.deepEqual(await get(0), { ...common, text });
	assert.deepEqual(await get(null), { ...common, text: lines.slice(-200).join("\n") + "\n" });
});

test("shell_get keeps the newest UTF-8 bytes and the end cursor when all retained output will not fit", async t => {
	const { tail, get } = shellOutput(t, 320000);
	const line = "x".repeat(999), text = `${line}\n`.repeat(350);
	tail.appendLines(Array(350).fill(line));
	const common = { state: "running", exit: null, cursor: text.length, dropped: true };
	assert.deepEqual(await get(0), { ...common, text: text.slice(-262144) });
	assert.deepEqual(await get(31000), { ...common, text: text.slice(-262144) });
});

test("shell_get reports a stale cursor even when all retained output fits", async t => {
	const { tail, get } = shellOutput(t, 10);
	tail.appendLines(["aaaa", "bbbb", "cccc"]);
	assert.deepEqual(await get(0), { state: "running", exit: null, dropped: true, cursor: 15, text: "bbbb\ncccc\n" });
});

test("shell_get requests a wire tail or all output from the cursor; oversized text keeps newest complete UTF-8 and the registry cursor", async (t) => {
	const { manager, jobs, reporter, input, read } = fixture(t);
	jobs.push(job()); reporter.ready(manager, ["shells"]);
	const get = (cursor?: unknown) => reporter.command(manager, { t: "shell_get", job: "s1", cursor });
	for (const bad of ["0", -1, 1.5, Infinity]) await assert.rejects(get(bad), /Invalid shell read cursor/);
	assert.deepEqual(await get(null), { text: input.text, cursor: 14, dropped: false, state: "running", exit: null });
	assert.deepEqual(read.mock.calls[0].arguments, ["s1", { mode: "wire", lines: 200 }]);
	input.dropped = true;
	assert.equal((await get(0) as { dropped: boolean }).dropped, true);
	assert.deepEqual(read.mock.calls[1].arguments, ["s1", { mode: "wire", cursor: 0 }]);
	const suffix = "z".repeat(256 * 1024 - 1);
	input.text = "before🙂" + suffix; input.dropped = false; input.cursor = Buffer.byteLength(input.text);
	assert.deepEqual(await get(14), { text: suffix, cursor: input.cursor, dropped: true, state: "running", exit: null });
});

test("shell_stop awaits the registry's final state; lost jobs give manual advice without calling stop", async (t) => {
	const { manager, jobs, reporter, stop } = fixture(t);
	jobs.push(job()); reporter.ready(manager, ["shells"]);
	const request = { t: "shell_stop" as const, job: "s1" };
	const done = Promise.withResolvers<{ state: "killed" }>();
	stop.mock.mockImplementation(() => done.promise);
	const reply = reporter.command(manager, request);
	assert.deepEqual(stop.mock.calls[0].arguments, ["s1"]);
	done.resolve({ state: "killed" });
	assert.deepEqual(await reply, { state: "killed" });
	jobs[0].state = "lost";
	await assert.rejects(reporter.command(manager, request), /no longer controls.*check the process/i);
	jobs[0].pid = 456;
	await assert.rejects(reporter.command(manager, request), /no longer controls.*check pid 456/i);
	assert.equal(stop.mock.callCount(), 1);
});

// §14.4: attached model `bash` calls, for a hub with `shells_fg`.
const FG = ["shells", "shells_fg"];
const call = (toolCallId: string, startedAt: number, command = "sleep 30"): ForegroundInfo => ({ toolCallId, command, startedAt, lastLine: "" });
const fgJob = (id: string, toolCallId: string, startedAt: number, lastLine = "") => ({
	id, name: "sleep", command: "sleep 30", state: "running", exit: null, wake: "none", startedAt, endedAt: null, lastLine, fg: true, call: toolCallId,
});

test("shells_fg: an attached call is reported after 2 s with fg, wake none and its call; without the feature frames are unchanged and no id is used", (t) => {
	for (const features of [["shells"], FG]) {
		const { clock, changes, manager, jobs, attached, sent, reporter, foreground, assignId } = fixture(t);
		reporter.ready(manager, features);
		const start = clock.timers.now();
		attached.push(call("toolu_1", start)); changes.emit("change");
		clock.advance(1999);
		assert.deepEqual(sent, [{ jobs: [] }]);
		clock.advance(1);
		if (features === FG) {
			assert.deepEqual(sent.at(-1), { jobs: [fgJob("s101", "toolu_1", start)] });
			assert.equal(assignId.mock.callCount(), 1);
			continue;
		}
		// The same session with a hand-over and an exit: exactly the §14.1 frames, and the view's foreground half is never asked.
		attached.length = 0; jobs.push({ ...job("s7"), wake: "exit" }); changes.emit("change");
		clock.advance(1000);
		jobs[0] = { ...jobs[0], state: "exited", exit: 0, endedAt: 2 }; changes.emit("change");
		clock.advance(5000);
		assert.deepEqual(sent.map((v) => JSON.stringify(v)), [
			'{"jobs":[]}',
			'{"jobs":[{"id":"s7","name":"dev","command":"make","state":"running","exit":null,"wake":"exit","startedAt":1,"endedAt":null,"lastLine":""}]}',
			'{"jobs":[{"id":"s7","name":"dev","command":"make","state":"exited","exit":0,"wake":"exit","startedAt":1,"endedAt":2,"lastLine":""}]}',
		]);
		assert.equal(foreground.mock.callCount() + assignId.mock.callCount(), 0);
		assert.equal(clock.pending(), 0);
	}
});

test("shells_fg: a call that ends before 2 s is never sent and uses no id, nor one that ends while the frame waits for the rate limit", (t) => {
	const { clock, changes, manager, attached, sent, reporter, assignId } = fixture(t);
	reporter.ready(manager, FG);
	attached.push(call("short", clock.timers.now())); changes.emit("change");
	clock.advance(1500);
	attached.length = 0; changes.emit("change");
	clock.advance(5000);
	assert.equal(clock.pending(), 0);
	// Due 500 ms after a frame: held to the one-second deadline, and gone by then.
	attached.push(call("late", clock.timers.now() - 1500, "sleep 1")); changes.emit("change");
	reporter.ready(manager, FG);
	assert.equal(sent.length, 2);
	clock.advance(500);
	assert.equal(sent.length, 2, "rate limit also covers attached calls");
	attached.length = 0; changes.emit("change");
	clock.advance(5000);
	assert.deepEqual(sent, [{ jobs: [] }, { jobs: [] }]);
	assert.equal(assignId.mock.callCount(), 0);
});

test("shells_fg: at most 8 attached calls, oldest first, each with an id from assignId; a call id the hub would refuse is left out", (t) => {
	const { clock, changes, manager, attached, sent, reporter, input } = fixture(t);
	const start = clock.timers.now();
	for (let i = 0; i < 10; i++) attached.push(call(`c${i}`, start + i));
	attached.splice(3, 0, call("x".repeat(129), start), call("", start));
	reporter.ready(manager, FG);
	changes.emit("change");
	clock.advance(3100);
	const [frame] = sent.slice(-1);
	assert.deepEqual(frame.jobs.map((j) => [j.id, (j as { call?: string }).call]), Array.from({ length: 8 }, (_, i) => [`s${101 + i}`, `c${i}`]));
	// The 2 s lastLine poll while viewed covers attached calls too.
	input.viewers = 1; reporter.refresh();
	attached[0].lastLine = "progress"; clock.advance(2000);
	assert.equal(sent.at(-1)!.jobs[0].lastLine, "progress");
});

test("shells_fg: a handed-over job keeps its call and loses fg while listed, also across a reconnect; a hub without the feature never sees call", (t) => {
	const { clock, changes, manager, jobs, attached, adoptedCalls, sent, reporter } = fixture(t);
	reporter.ready(manager, FG);
	const start = clock.timers.now();
	attached.push(call("toolu_9", start)); changes.emit("change");
	clock.advance(2000);
	assert.deepEqual(sent.at(-1), { jobs: [fgJob("s101", "toolu_9", start)] });
	// Hand-over: the runner moves it from foreground() to list() under the same id, and the job keeps its call.
	attached.length = 0;
	jobs.push({ ...job("s101"), name: "sleep", command: "sleep 30", wake: "exit", startedAt: start });
	adoptedCalls.set("s101", "toolu_9");
	changes.emit("change"); clock.advance(1000);
	const adopted = { ...jobs[0], call: "toolu_9" };
	assert.deepEqual(sent.at(-1), { jobs: [adopted] });
	reporter.stop(); reporter.ready(manager, FG);
	assert.deepEqual(sent.at(-1), { jobs: [adopted] }, "kept for as long as the job is listed");
	reporter.ready(manager, ["shells"]);
	assert.deepEqual(sent.at(-1), { jobs: [jobs[0]] });
});

test("shells_fg: the call comes from the adopted job itself: a fresh reporter after /reload, a hand-over before 2 s or while disconnected", (t) => {
	const { manager, jobs, attached, adoptedCalls, sent, reporter, newReporter } = fixture(t);
	// Handed over before its first fg frame (key or timeout within 2 s), and while no hub was connected.
	jobs.push({ ...job("s1"), wake: "exit" }, { ...job("s2"), wake: "exit" });
	adoptedCalls.set("s1", "toolu_early").set("s2", "toolu_offline");
	reporter.ready(manager, FG);
	assert.deepEqual(sent.at(-1)!.jobs.map((j) => [j.id, j.call]), [["s1", "toolu_early"], ["s2", "toolu_offline"]]);
	// `/reload` of remote-control: a new reporter, the same registry.
	reporter.stop();
	const fresh = newReporter();
	t.after(() => fresh.stop());
	fresh.ready(manager, FG);
	assert.deepEqual(sent.at(-1)!.jobs.map((j) => [j.id, j.call]), [["s1", "toolu_early"], ["s2", "toolu_offline"]]);
	// An empty or over-long call is left out; the job is still sent.
	adoptedCalls.set("s1", "").set("s2", "x".repeat(129));
	fresh.ready(manager, FG);
	assert.deepEqual(sent.at(-1)!.jobs.map((j) => "call" in j), [false, false]);
	assert.equal(attached.length, 0);
});

test("shells_fg: no two jobs in a frame share a call: a younger attached duplicate is not sent, a listed duplicate goes without call", (t) => {
	const { clock, changes, manager, jobs, attached, adoptedCalls, sent, reporter, assignId } = fixture(t);
	const start = clock.timers.now();
	attached.push(call("dup", start), call("dup", start + 1), call("other", start + 2));
	jobs.push({ ...job("s5"), wake: "exit" });
	adoptedCalls.set("s5", "dup");
	reporter.ready(manager, FG);
	changes.emit("change");
	clock.advance(3000);
	const frame = sent.at(-1)!.jobs as { id: string; call?: string; fg?: true }[];
	assert.deepEqual(frame.map((j) => [j.id, j.call, j.fg]), [["s101", "dup", true], ["s102", "other", true], ["s5", undefined, undefined]]);
	assert.equal(assignId.mock.callCount(), 2, "the duplicate used no id");
	const calls = frame.flatMap((j) => (j.call === undefined ? [] : [j.call]));
	assert.equal(new Set(calls).size, calls.length);
});

test("shell_background hands an attached call over; refusals map to the panel's texts; get and stop work on an attached call", async (t) => {
	const { clock, changes, manager, jobs, attached, reporter, read, stop, background } = fixture(t);
	reporter.ready(manager, ["shells"]);
	await assert.rejects(reporter.command(manager, { t: "shell_background", job: "s101" }), /not available/);
	reporter.ready(manager, FG);
	attached.push(call("toolu_1", clock.timers.now()), call("toolu_2", clock.timers.now() + 500)); changes.emit("change");
	clock.advance(2000);
	const cmd = (kind: "shell_get" | "shell_stop" | "shell_background", job: unknown) => reporter.command(manager, { t: kind, job, cursor: null });
	await assert.rejects(cmd("shell_background", "s102"), { message: "This command is no longer in the foreground." }, "an attached call without an id is not addressable");
	for (const bad of [7, "s101 ", "../s1", "s1000000", ""]) await assert.rejects(cmd("shell_background", bad), /Invalid shell job id/);
	// Well-formed but neither attached nor listed: it has just ended (its removal frame is on its way).
	await assert.rejects(cmd("shell_background", "s999"), { message: "This command is no longer in the foreground." });

	assert.deepEqual(await cmd("shell_background", "s101"), { state: "running" });
	assert.deepEqual(background.mock.calls[0].arguments, ["s101"]);
	const refusals = [
		["limit", "8 shells are already running. Stop one first."],
		["ended", "This command is no longer in the foreground."],
		["stopping", "This command is no longer in the foreground."],
		["closed", "This command is no longer in the foreground."],
	] as const;
	for (const [code, text] of refusals) {
		background.mock.mockImplementationOnce(() => ({ refused: "prose that is not matched", code }));
		await assert.rejects(cmd("shell_background", "s101"), { message: text });
	}

	assert.deepEqual(await cmd("shell_get", "s101"), { state: "running", exit: null, text: "<output>\n\tx", cursor: 14, dropped: false });
	assert.deepEqual(read.mock.calls.at(-1)!.arguments, ["s101", { mode: "wire", lines: 200 }]);
	assert.deepEqual(await cmd("shell_stop", "s101"), { state: "killed" });
	assert.deepEqual(stop.mock.calls.at(-1)!.arguments, ["s101"]);

	// Handed over (now a listed job): no longer in the foreground, and the view is not asked.
	attached.shift(); jobs.push({ ...job("s101"), wake: "exit" }); changes.emit("change");
	const calls = background.mock.callCount();
	await assert.rejects(cmd("shell_background", "s101"), { message: "This command is no longer in the foreground." });
	assert.equal(background.mock.callCount(), calls);
});
