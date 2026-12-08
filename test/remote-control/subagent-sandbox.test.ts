import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sandboxSignalUnavailable, sandboxProcessEnv, signalSandboxRunner } from "./subagent-sandbox.mjs";

test("a status-file PID is never signalled without the live sandbox marker", { skip: sandboxSignalUnavailable() }, async () => {
	const root = mkdtempSync(join(tmpdir(), "rc-pid-proof-"));
	const proc = spawn(process.execPath, ["-e", "process.send('ready'); setInterval(() => {}, 60000)"], {
		env: { PI_SUBAGENTS_TEMP_ROOT: root, ...sandboxProcessEnv }, stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const exited = once(proc, "exit");
	try {
		await once(proc, "message");
		assert.deepEqual(signalSandboxRunner(proc.pid, `${root}-other`, "SIGTERM"), []);
		assert.deepEqual(signalSandboxRunner(proc.pid, root, "SIGTERM"), [proc.pid]);
		assert.deepEqual(await exited, [null, "SIGTERM"]);
	} finally {
		proc.kill(); // a held child handle, never a PID read from disk
		await exited;
		rmSync(root, { recursive: true, force: true });
	}
});

test("e2e setup and teardown exceptions fail even if earlier steps are green", async () => {
	const { runE2eSuite } = await import("./subagent-sandbox.mjs");
	for (const failAt of ["setup", "teardown"]) {
		const results = [{ name: "prior", ok: true }];
		await runE2eSuite("subagents", async () => {
			if (failAt === "setup") throw new Error(failAt);
			results.push({ name: "step", ok: true });
			throw new Error(failAt);
		}, results);
		assert.equal(results.filter((r) => !r.ok).length, 1);
	}
});


test("a live process with the status-file sandbox path but not the launch marker is refused", async () => {
	const root = mkdtempSync(join(tmpdir(), "rc-pid-scope-"));
	const child = spawn(process.execPath, ["-e", "process.send(1); setInterval(() => {}, 10000)"], {
		env: { PI_SUBAGENTS_TEMP_ROOT: root }, stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const exited = once(child, "exit");
	try { await once(child, "message"); assert.deepEqual(signalSandboxRunner(child.pid, root, "SIGTERM"), []); }
	finally { child.kill(); await exited; rmSync(root, { recursive: true, force: true }); }
});


test("unsupported live signal steps give a specific skip reason, not a numeric-PID fallback", () => {
	assert.match(sandboxSignalUnavailable("darwin", () => true)!, /Linux/);
	assert.match(sandboxSignalUnavailable("linux", () => false)!, /python3.*pidfd_open/);
	assert.equal(sandboxSignalUnavailable("linux", () => true), undefined);
});
