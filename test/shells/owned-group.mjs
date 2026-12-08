// Linux test fixture: pin identities before checking parentage. Even failure cleanup can
// signal only the test shell and its own detached helper, not a later user of either pid.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

function pin(pid) {
	assert.ok(Number.isSafeInteger(pid) && pid > 1);
	const fd = openSync(`/proc/${pid}`, "r");
	const stat = readFileSync(`/proc/self/fd/${fd}/stat`, "utf8");
	const [, parent, group, session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return {
		pid,
		parent: Number(parent),
		group: Number(group),
		session: Number(session),
		signal(name) {
			execFileSync("python3", ["-c", `import signal, sys
try: signal.pidfd_send_signal(3, getattr(signal, sys.argv[1]))
except ProcessLookupError: pass`, name], { stdio: ["ignore", "ignore", "pipe", fd] });
		},
		close: () => closeSync(fd),
	};
}
export async function expectEmptyGroup(pgid) {
	for (let i = 0; i < 100; i++) {
		try {
			process.kill(-pgid, 0);
		} catch (e) {
			if (e.code === "ESRCH") return;
			throw e;
		}
		await delay(20);
	}
	assert.fail(`process table still contains test group ${pgid}`);
}
export function ownedGroup(text, piPid) {
	const [pid, parent, descendant] = text.split(" ").map(Number);
	const shell = pin(pid),
		host = pin(parent),
		child = descendant ? pin(descendant) : undefined;
	assert.equal(shell.parent, host.pid);
	assert.equal(host.parent, piPid);
	assert.equal(host.group, host.pid);
	assert.equal(host.session, host.pid);
	assert.equal(shell.group, host.group);
	if (child) {
		assert.equal(child.parent, shell.pid);
		assert.equal(child.group, host.group);
	}
	const outside = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
	assert.notEqual(outside.pid, host.group);
	const closed = once(outside, "close");
	return {
		shell, host, child,
		async cleanup() {
			try {
				assert.equal(outside.exitCode, null);
				assert.equal(outside.signalCode, null);
				assert.match(readFileSync(`/proc/${outside.pid}/stat`, "utf8"), /\) [RS] /, "outside group still running");
			} finally {
				outside.kill("SIGKILL");
				await closed;
				for (const p of [child, shell, host]) {
					if (!p) continue;
					try { p.signal("SIGKILL"); }
					finally { p.close(); }
				}
				await expectEmptyGroup(host.group);
			}
		},
	};
}
