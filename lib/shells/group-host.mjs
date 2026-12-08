// This detached session/group leader normally signals its own group. Pi has a separate
// deadline while it still owns this process as an unreaped child.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// Fail closed if someone runs/imports this file without the runner's detached fork. Never
// install a group-signal handler in the caller's group, even as a result of a launch mistake.
function ownsGroup() {
	if (!process.connected || !process.send) return false;
	if (process.platform === "linux") {
		const stat = readFileSync("/proc/self/stat", "utf8");
		const [, , pgid, sid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return Number(pgid) === process.pid && Number(sid) === process.pid;
	}
	const pgid = spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8", timeout: 200 });
	return pgid.status === 0 && Number(pgid.stdout.trim()) === process.pid;
}
if (!ownsGroup()) throw Error("Shell host requires its own detached process group");

let child,
	stopping = false,
	ended = false,
	finished = false,
	deadline;
const tell = (message) => {
	if (process.connected) process.send(message, () => {});
};
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) {
	process.on(signal, () => {
		if (stopping) return; // including the TERM we send to our own group
		tell({ type: "interrupted", signal });
		stop();
	});
}

function finish(signal) {
	if (finished) return;
	finished = true;
	clearTimeout(deadline);
	// Send the outcome before killing our own group. This final sweep also covers a descendant
	// forking during the process-table snapshot. An escaped session is intentionally not reached.
	const sweep = () => process.kill(0, "SIGKILL");
	if (process.connected) process.send({ type: "finished", signal }, sweep);
	else sweep();
}
function checkGroup() {
	if (finished || !ended) return;
	// ps is only a fast path, never the authority for a signal. If unavailable, keep the full grace.
	// The observer runs in a separate session and doesn't appear as a member of our group.
	const ps = spawnSync("/bin/ps", ["-s", String(process.pid), "-o", "pgid=,stat="], {
		encoding: "utf8",
		detached: true,
		timeout: 200,
	});
	if (ps.status !== 0) return;
	const live = ps.stdout
		.trim()
		.split("\n")
		.filter((row) => {
			const [group, state] = row.trim().split(/\s+/);
			return Number(group) === process.pid && !state.startsWith("Z");
		});
	if (live.length <= 1) finish("SIGTERM");
	else setTimeout(checkGroup, 100);
}
function stop() {
	if (stopping) return;
	stopping = true;
	process.kill(0, "SIGTERM");
	deadline = setTimeout(() => finish("SIGKILL"), 5000);
}
function shellEnded() {
	ended = true;
	stop();
	checkGroup();
}
process.on("disconnect", stop);
process.on("message", (msg) => {
	if (msg.type === "stop") return stop();
	if (msg.type !== "start" || child || stopping) return;
	try {
		child = spawn(msg.shell, [...msg.args, msg.command], { cwd: msg.cwd, env: msg.env, stdio: ["ignore", 1, 2] });
		child.on("spawn", () => tell({ type: "started", pid: child.pid }));
		child.on("error", (error) => {
			tell({ type: "failed", error: error.message });
			shellEnded();
		});
		child.on("exit", (code, signal) => {
			tell({ type: "exit", code, signal });
			shellEnded();
		});
	} catch (error) {
		tell({ type: "failed", error: error.message });
		shellEnded();
	}
});
