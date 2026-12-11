import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { ShellSession } from "../../lib/shells/runner.ts";
import { messageText } from "../../lib/shells/wakes.ts";
import { expectEmptyGroup, ownedGroup } from "./owned-group.mjs";
import { commands } from "./fixture-commands.mjs";
import { FakeClock } from "./fake-clock.ts";

async function until(check: () => boolean) {
	for (let n = 0; n < 100; n++) {
		if (check()) return;
		await delay(20);
	}
	assert.fail("timed out");
}
async function fixture(t: TestContext, command = commands.group, quiet = false, session = new ShellSession()) {
	const sent: string[] = [];
	session.wakes.bind((n) => sent.push(messageText(n)));
	const j = await session.start(
		{ command, wake: quiet ? "none" : "exit" },
		{ shell: "/bin/bash", args: ["-c"], cwd: tmpdir(), env: { PATH: "/usr/bin:/bin" } },
	);
	const read = () => session.view.read(j.id);
	await until(() => !!read().text);
	const group = ownedGroup(read().text, process.pid);
	t.after(async () => { try { await group.cleanup(); } finally { await session.close(); } });
	return { session, j, read, sent, ...group };
}

test("group-host: owner kills reported command pid, not the helper", async (t) => {
	const { j, shell, host, read, sent } = await fixture(t);
	assert.equal(j.pid, shell.pid);
	shell.signal("SIGTERM");
	await until(() => sent.length === 1);
	assert.equal(read().state, "killed");
	assert.equal(read().exit, "SIGTERM");
	await expectEmptyGroup(host.group);
});
for (const signal of ["SIGINT", "SIGHUP", "SIGQUIT"]) {
	test(`group-host: ${signal} to helper stops the complete group`, async (t) => {
		const { host, read, sent } = await fixture(t);
		host.signal(signal);
		await until(() => sent.length === 1);
		assert.equal(read().state, "killed");
		assert.equal(read().exit, "SIGTERM");
		await expectEmptyGroup(host.group);
	});
}
test("group-host: stop of suspended helper has independent 8s group deadline", async (t) => {
	const { session, j, host, read, sent } = await fixture(t);
	host.signal("SIGSTOP");
	const rescue = setTimeout(() => host.signal("SIGCONT"), 11000);
	try {
		const start = Date.now();
		await session.view.stop(j.id);
		assert.ok(Date.now() - start < 10000, "stop within 10s without executing helper code");
		assert.equal(read().exit, "SIGKILL");
		await expectEmptyGroup(host.group);
		assert.equal(sent.length, 0, "manual stop stays quiet");
	} finally {
		clearTimeout(rescue);
	}
});
test("group-host: helper killed outright leaves resistant command alone; lost is reported once even for a quiet job", async (t) => {
	const { session, j, host, shell, read, sent } = await fixture(t, `trap '' TERM; ${commands.group}`, true);
	const probe = t.mock.method(process, "kill"); // spy on the parent, never the helper or pi
	host.signal("SIGKILL");
	await until(() => read().state !== "running");
	assert.equal(read().state, "lost");
	assert.equal(session.view.list()[0].pid, shell.pid);
	assert.equal(session.view.holdCount(), 1, "the surviving group holds the session");
	await until(() => sent.length === 1);
	assert.match(sent[0], /may still be running/);
	assert.ok(sent[0].includes(String(shell.pid)));
	await assert.rejects(session.view.stop(j.id), /cannot stop.*verify.*kill/is);
	await session.close();
	assert.ok(existsSync(`/proc/${shell.pid}`), "pi did not signal the command on exit, stop or close");
	assert.equal(sent.length, 1);
	assert.deepEqual(probe.mock.calls.map((c) => c.arguments), [[-host.group, 0], [-host.group, 0]], "only nondelivering probes");
	shell.signal("SIGKILL"); // only the test, through the command's pinned handle
	await expectEmptyGroup(host.group);
});
test("ShellView.holdCount retains a lost group across pruning until its exit is verified", async (t) => {
	const { session, j, host, shell, read } = await fixture(t);
	host.signal("SIGKILL");
	await until(() => read().state === "lost");
	for (let i = 0; i < 20; i++) {
		const attached = session.attach({ command: "finished command", wake: "none" }, { release() {}, abort() {} })!;
		assert.deepEqual(attached.background("user"), { state: "running" });
		attached.end({ exitCode: 0 });
	}
	assert.ok(!session.view.list().some(job => job.id === j.id), "the lost entry is pruned from finished history");
	assert.equal(session.view.holdCount(), 1, "pruning cannot spend the session's hold");
	shell.signal("SIGKILL");
	await expectEmptyGroup(host.group);
	assert.equal(session.view.holdCount(), 0, "ESRCH is a verified group exit");
});

test("group-host: unexpected helper death with an empty group is killed, not lost", async (t) => {
	// The TERM-resistant child holds the helper in its normal five-second cleanup after shell exit.
	const { host, shell, child, read, sent } = await fixture(t, "trap '' TERM; sleep 45 & echo $$ $PPID $!; wait");
	shell.signal("SIGKILL");
	await until(() => !existsSync(`/proc/${shell.pid}`));
	host.signal("SIGSTOP");
	child!.signal("SIGKILL");
	await until(() => !existsSync(`/proc/${child!.pid}`));
	host.signal("SIGKILL");
	await until(() => sent.length === 1);
	assert.equal(read().state, "killed");
	assert.match(sent[0], /helper/i);
	await expectEmptyGroup(host.group);
});

test("group-host: loss before pid announcement fails start without substituting the helper's pid", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "shells-pid-gap-"));
	const session = new ShellSession(), sent: string[] = [];
	session.wakes.bind((n) => sent.push(messageText(n)));
	const command = "echo $$ $PPID > pair; exec sleep 45";
	// Lose just the started frame from this test's helper, then kill the real helper.
	// This exercises the pre-IPC window without a scheduling race or a production hook.
	const emit = ChildProcess.prototype.emit;
	t.mock.method(ChildProcess.prototype, "emit", function (this: ChildProcess, event: string, ...args: any[]) {
		if (event === "message" && args[0]?.type === "started" && this.spawnargs.at(-1)?.endsWith("/group-host.mjs"))
			return false;
		return Reflect.apply(emit, this, [event, ...args]);
	});
	try {
		const starting = session.start({ command }, { shell: "/bin/bash", args: ["-c"], cwd, env: { PATH: "/usr/bin:/bin" } });
		const rejected = assert.rejects(starting, /may still be running.*pid was not reported/is);
		await until(() => existsSync(join(cwd, "pair")) && !!readFileSync(join(cwd, "pair"), "utf8").trim());
		const group = ownedGroup(readFileSync(join(cwd, "pair"), "utf8").trim(), process.pid);
		try {
			group.host.signal("SIGKILL");
			await rejected;
			await until(() => sent.length === 1);
			assert.ok(sent[0].includes(command) && sent[0].includes(cwd));
			assert.ok(!sent[0].includes(String(group.host.pid)));
			assert.equal(session.view.list()[0].state, "lost");
			assert.ok(!("pid" in session.view.list()[0]));
		} finally {
			await group.cleanup();
		}
	} finally {
		await session.close();
		rmSync(cwd, { force: true, recursive: true });
	}
});

test("group-host: session close has a total bound even without a confirmed exit after escalation", async (t) => {
	const clock = new FakeClock();
	const { session, host } = await fixture(t, commands.group, true, new ShellSession(clock));
	host.signal("SIGSTOP");
	// Simulate SIGKILL accepted but exit not observable (e.g. uninterruptible sleep).
	const kill = process.kill;
	const sends: number[] = [];
	const spy = t.mock.method(process, "kill", (pid: number, signal: NodeJS.Signals | number) => {
		if (signal === 0) return kill(pid, signal);
		assert.equal(pid, -host.group);
		assert.equal(signal, "SIGKILL");
		sends.push(clock.now());
		return true;
	});
	let closed = false;
	try {
		const closing = session.close().then(() => { closed = true; });
		clock.tick(9999);
		await delay(0);
		assert.deepEqual(sends, [8000]);
		assert.equal(closed, false);
		clock.tick(1);
		await delay(0);
		assert.equal(closed, true);
		await closing;
	} finally {
		spy.mock.restore();
		host.signal("SIGCONT");
	}
});

test("group-host: accepted escalation with a surviving group cannot be reported as clean", async (t) => {
	const clock = new FakeClock(), { session, j, host, shell, read } = await fixture(t, commands.group, false, new ShellSession(clock));
	host.signal("SIGSTOP");
	// POSIX group kill succeeds if *any* member can be signalled. Simulate that
	// only the helper accepts it, without changing credentials on the test machine.
	const kill = process.kill;
	t.mock.method(process, "kill", (pid: number, signal: NodeJS.Signals | number) => {
		if (signal === 0) return kill(pid, signal);
		assert.equal(pid, -host.group);
		assert.equal(signal, "SIGKILL");
		host.signal("SIGKILL");
		return true;
	});
	const refused = assert.rejects(session.view.stop(j.id), /may still be running/);
	clock.tick(8000);
	await refused;
	assert.equal(read().state, "lost");
	assert.equal(session.view.list()[0].pid, shell.pid);
});
