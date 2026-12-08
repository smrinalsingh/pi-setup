import test from "node:test";
import assert from "node:assert/strict";
import { startInfo, finish, orderJobs, statusText, rowText } from "../../lib/shells/jobs.ts";
import { shellEnv } from "../../lib/shells/shell-env.ts";
import { compileMatch } from "../../lib/shells/match.ts";
test("startInfo: defaults, sanitised metadata, bounded commands and argument validation", () => {
	const job = startInfo("s1", { command: "  hello " + "a".repeat(200) }, 5);
	assert.equal(job.name, "hello");
	assert.equal(job.command.length, 200);
	assert.equal(job.exit, null);
	assert.equal(job.wake, "exit");
	for (const args of [
		{},
		{ command: " " },
		{ command: "a".repeat(20001) },
		{ name: "x".repeat(41) },
		{ match: "x" },
		{ timeout: 0 },
		{ timeout: 86401 },
	])
		assert.throws(() => startInfo("s1", { ...(Object.keys(args).length ? { command: "x" } : {}), ...args }, 0));
});
test("finish, orderJobs and rowText: terminal transitions occur once; running first, newest launch first", () => {
	const jobs = [1, 2, 3, 4].map((n) => startInfo(`s${n}`, { command: "echo", wake: n === 2 ? "lines" : "exit" }, n * 1000));
	assert.equal(statusText(jobs), "4 shells · 1 monitor");
	assert.ok(finish(jobs[0], "failed", "ENOENT", 2000));
	assert.ok(!finish(jobs[0], "exited", 1, 4000));
	finish(jobs[2], "exited", 1, 5100);
	jobs[2].lastLine = "done";
	assert.equal(rowText(jobs[2], 9000), "s3 echo · exited (1) · 2s · command output: done");
	assert.deepEqual(
		orderJobs(jobs).map((j) => j.id),
		["s4", "s2", "s3", "s1"],
	);
	assert.equal(statusText(jobs), "2 shells · 1 monitor");
	finish(jobs[0], "killed", "SIGTERM", 5200);
	assert.equal(statusText(jobs), "1 shell · 1 monitor");
	finish(jobs[1], "exited", 0, 5200);
	assert.equal(statusText(jobs), undefined);
});
test("shellEnv matches local bash: bin path, live session vars, no stale optional metadata", () => {
	const env = shellEnv({ PATH: "/usr/bin", PI_SESSION_FILE: "stale", PI_REASONING_LEVEL: "stale" }, "/agent", {
		id: "here",
		provider: "p",
		model: "m",
	});
	assert.deepEqual(env, { PATH: "/agent/bin:/usr/bin", PI_SESSION_ID: "here", PI_MODEL: "m", PI_PROVIDER: "p" });
	assert.equal(shellEnv(env, "/agent", { id: "next" }).PATH, env.PATH);
});
test("compileMatch: syntax rejected at start; pathological backtracking has a real deadline", () => {
	assert.throws(() => compileMatch("["), /Invalid match/);
	assert.deepEqual(Array.from(compileMatch("^x")(["a", "xy", "x"])), ["xy", "x"]);
	assert.throws(() => compileMatch("(a+)+b")(["a".repeat(500)]), { code: "ERR_SCRIPT_EXECUTION_TIMEOUT" });
});
