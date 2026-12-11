import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ShellSession, type Launch } from "../../lib/shells/runner.ts";
import { messageText } from "../../lib/shells/wakes.ts";
const launch: Launch = { shell: "/bin/bash", args: ["-c"], cwd: tmpdir(), env: { PATH: "/usr/bin:/bin" } };
async function until(check: () => unknown) {
	for (let i = 0; i < 250; i++) {
		if (check()) return;
		await delay(20);
	}
	assert.fail("timed out");
}
function logDirectory() {
	return join(tmpdir(), readdirSync(tmpdir()).find((p) => p.startsWith(`pi-shells-${process.pid}-`))!);
}
test("ShellView.holdCount includes unnamed foreground commands and counts a handover once", async t => {
	const session = new ShellSession();
	t.after(() => session.close());
	const counts: number[] = [];
	session.view.subscribe(() => counts.push(session.view.holdCount()));
	const control = { release() {}, abort() {} };
	const foreground = session.attach({ command: "owner command", quiet: true, wake: "none" }, control)!;
	assert.deepEqual(session.view.foreground(), [], "a user's command has no tool-call id");
	assert.equal(session.view.holdCount(), 1);
	assert.deepEqual(foreground.background("user"), { state: "running" });
	assert.equal(session.view.holdCount(), 1);
	const other = session.attach({ command: "model command", call: "tool-1", wake: "none" }, control)!;
	other.end({ exitCode: 0 });
	foreground.end({ exitCode: 0 });
	assert.deepEqual(counts, [1, 1, 2, 1, 0]);
});

test("runner: raw private capped log; sanitized read and detached view snapshots; deletes logs at end", async (t) => {
	const session = new ShellSession(undefined, undefined, 12);
	t.after(() => session.close());
	const view = session.view,
		changes: string[] = [];
	const unsub = view.subscribe(() => changes.push(view.list()[0]?.state));
	await session.start({ command: "printf '\\033[31mred\\n'; printf 'err\\nmore' >&2", wake: "none" }, launch);
	await until(() => view.list()[0].state !== "running");
	const dir = logDirectory();
	const log = join(dir, "s1.log");
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.equal(statSync(log).mode & 0o777, 0o600);
	assert.deepEqual(readFileSync(log), Buffer.from("\x1b[31mred\nerr"));
	assert.deepEqual(view.read("s1"), { state: "exited", exit: 0, text: "red\nerr\nmore", cursor: 13, dropped: true });
	assert.deepEqual(view.read("s1", { mode: "wire" }), { state: "exited", exit: 0, text: "red\nerr\nmore", cursor: 12, dropped: true });
	view.list()[0].name = "changed";
	assert.notEqual(view.list()[0].name, "changed");
	assert.deepEqual(changes, ["running", "exited"]);
	unsub();
	await session.close();
	assert.ok(!existsSync(dir));
});
test("runner: failed spawn retained; last 20 finished jobs; unknown IDs name valid ones", async (t) => {
	const s = new ShellSession();
	t.after(() => s.close());
	await assert.rejects(s.start({ command: "echo ok" }, { ...launch, shell: "/no/such/test-shell" }), /s1:.*ENOENT/);
	assert.equal(s.view.read("s1").state, "failed");
	for (let i = 0; i < 20; i++) {
		const j = await s.start({ command: "echo ok", wake: "none" }, launch);
		await until(() => s.view.read(j.id).state !== "running");
	}
	assert.equal(s.view.list().length, 20);
	assert.throws(() => s.view.read("s1"), /Valid ids: s2, s3/);
	const sent: string[] = [];
	s.wakes.bind((n) => sent.push(messageText(n)));
	await until(() => sent.length === 1);
	assert.match(sent[0], /echo \(s1\) failed .*ENOENT/); // Evicting a log must not evict its undelivered exit.
});
test("group host: cleans redirected descendant on natural shell exit; stubborn group gets 5s TERM then KILL", async (t) => {
	const s = new ShellSession();
	t.after(() => s.close());
	const a = await s.start({ command: "sleep 60 >/dev/null 2>&1 & echo $!" }, launch);
	await until(() => s.view.read(a.id).state !== "running");
	assert.ok(!existsSync(`/proc/${a.pid}`));
	const child = Number(s.view.read(a.id).text);
	assert.ok(child > 1);
	await until(() => !existsSync(`/proc/${child}`));
	const b = await s.start({ command: "trap '' TERM; echo ready; exec sleep 60", wake: "exit" }, launch);
	await until(() => s.view.read(b.id).text === "ready");
	const start = Date.now();
	await s.view.stop(b.id);
	assert.ok(Date.now() - start >= 4800);
	assert.equal(s.view.read(b.id).exit, "SIGKILL");
	assert.ok(!existsSync(`/proc/${b.pid}`));
});
test("runner: timeout reports last 20 lines, and a pathological match stops only the monitor", async (t) => {
	const s = new ShellSession();
	t.after(() => s.close());
	const sent: string[] = [];
	s.wakes.bind((n) => sent.push(messageText(n)));
	const a = await s.start({ command: "for i in {1..25}; do echo line$i; done; exec sleep 30", timeout: 1 }, launch);
	await until(() => sent.length === 1);
	assert.match(sent[0], /timeout/);
	assert.match(sent[0], /\nline6\n/);
	assert.doesNotMatch(sent[0], /\nline5\n/);
	assert.equal(s.view.read(a.id).state, "killed");
	await s.start({ command: "printf '%0500d\\n' 0 | tr 0 a; exec sleep 30", wake: "lines", match: "(a+)+b" }, launch);
	await until(() => sent.length === 2);
	assert.match(sent[1], /match exceeded its time limit/);
});
test("runner: raw arrival order across streams, live partial cursor, monitor assembles only stdout", async (t) => {
	const s = new ShellSession(undefined, { gather: 1, spacing: 5, messages: 100 });
	t.after(() => s.close());
	const sent: string[] = [];
	s.wakes.bind((n) => sent.push(messageText(n)));
	const j = await s.start(
		{ command: "printf one; sleep .25; printf 'err\\n' >&2; sleep .05; printf 'two\\n'", wake: "lines", match: "^onetwo$" },
		launch,
	);
	await until(() => s.view.read(j.id).text === "one");
	const cursor = s.view.read(j.id).cursor;
	await until(() => s.view.read(j.id).state === "exited");
	assert.equal(s.view.read(j.id).text, "oneerr\ntwo");
	assert.equal(s.view.read(j.id, { cursor }).text, "err\ntwo");
	await until(() => sent.some((n) => n.includes("exited")));
	assert.match(sent.join("\n"), /printed:\nonetwo/);
});

test("runner: six-byte raw cap does not freeze matching, exit diagnostics or the read tail", async (t) => {
	const s = new ShellSession(undefined, { gather: 1, spacing: 5, messages: 100 }, 6);
	const cwd = mkdtempSync(join(tmpdir(), "shells-cap-"));
	t.after(async () => {
		await s.close();
		rmSync(cwd, { recursive: true, force: true });
	});
	const sent: string[] = [];
	s.wakes.bind((n) => sent.push(messageText(n)));
	const j = await s.start(
		{ command: "echo early; echo final-diagnostic; while [ ! -e release ]; do sleep .02; done", wake: "lines", match: "^final-" },
		{ ...launch, cwd },
	);
	await until(() => sent.length === 1);
	assert.match(sent[0], /printed:\nfinal-diagnostic/);
	assert.equal(s.view.read(j.id).text, "early\nfinal-diagnostic");
	assert.equal(s.view.read(j.id).dropped, true);
	assert.equal(readFileSync(join(logDirectory(), `${j.id}.log`), "utf8"), "early\n");
	writeFileSync(join(cwd, "release"), "");
	await until(() => sent.length === 2);
	assert.match(sent[1], /exited.*\nearly\nfinal-diagnostic/s);
});

test("runner: a split stdout UTF-8 character and split stderr OSC cannot corrupt the opposite pipe", async (t) => {
	const s = new ShellSession(), cwd = mkdtempSync(join(tmpdir(), "shells-pipes-"));
	t.after(async () => {
		await s.close();
		rmSync(cwd, { recursive: true, force: true });
	});
	const writes = [
		["printf '\\xe2'", 1], ["printf 'warning\\n' >&2", 8], ["printf '\\x82\\xac\\n'", 3],
		["printf '\\033]0;hidden' >&2", 10], ["printf 'visible\\n'", 8], ["printf 'payload\\007done\\n' >&2", 13],
	] as const;
	const command = writes.map(([write], i) => `${write}; while [ ! -e gate${i} ]; do sleep .02; done`).join("; ");
	const j = await s.start({ command }, { ...launch, cwd });
	const log = join(logDirectory(), `${j.id}.log`);
	let size = 0;
	// Gate on actual receipt of bytes, not sleeps: OS scheduling cannot coalesce both halves before stderr.
	for (const [i, [, bytes]] of writes.entries()) {
		size += bytes;
		await until(() => statSync(log).size === size);
		writeFileSync(join(cwd, `gate${i}`), "");
	}
	await until(() => s.view.read(j.id).state === "exited");
	assert.equal(s.view.read(j.id).text, "warning\n€\nvisible\ndone");
});
