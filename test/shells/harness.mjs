import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { sandboxProcessEnv, stopSandboxRunners } from "../remote-control/subagent-sandbox.mjs";

export const repo = resolve(import.meta.dirname, "../..");
export const liveModel = "cliproxy/claude-haiku-4-5-20251001";
export async function until(fn, label, ms = 12000) {
	const end = Date.now() + ms;
	do {
		const value = fn();
		if (value) return value;
		await delay(20);
	} while (Date.now() < end);
	throw Error(`timeout: ${label}`);
}
const ownCwds = (root) =>
	readdirSync("/proc").flatMap((pid) => {
		if (!/^\d+$/.test(pid)) return [];
		try {
			const cwd = readlinkSync(`/proc/${pid}/cwd`);
			return cwd === root || cwd.startsWith(root + "/") ? [pid] : [];
		} catch {
			return [];
		}
	});
export function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "shells-e2e-")),
		paths = Object.fromEntries(["agent", "subroot", "cwd", "home", "tmp"].map((name) => [name, join(root, name)]));
	for (const path of Object.values(paths)) mkdirSync(path);
	writeFileSync(join(root, "agents"), "0");
	writeFileSync(join(root, "events"), "");
	writeFileSync(join(paths.cwd, "sample.txt"), "SHELL-OUTPUT-MARKER\n");
	writeFileSync(
		join(paths.agent, "settings.json"),
		JSON.stringify({ compaction: { keepRecentTokens: 5 }, tuiMode: "regular", hideThinkingBlock: true }),
	);
	const processes = new Set();
	const clean = Object.fromEntries(
		Object.entries(process.env).filter(
			([k]) => k !== "PI_RC" && !k.startsWith("PI_SUBAGENT") && !k.startsWith("JITI_") && k !== "NODE_OPTIONS",
		),
	);
	const env = {
		...clean,
		...sandboxProcessEnv,
		HOME: paths.home,
		TMPDIR: paths.tmp,
		XDG_CONFIG_HOME: join(paths.home, ".config"),
		XDG_DATA_HOME: join(paths.home, ".local/share"),
		XDG_CACHE_HOME: join(paths.home, ".cache"),
		PI_CODING_AGENT_DIR: paths.agent,
		PI_SUBAGENTS_TEMP_ROOT: paths.subroot,
		SHELLS_TEST_ROOT: root,
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
		JITI_FS_CACHE: "0",
		TERM: "xterm-256color",
	};
	function launch(args, { childMode = false, model = "shell-fixture/script", droid = false, wrapper = false, probeFirst = false, pty = false } = {}) {
		const ext = wrapper ? join(root, "reload-wrapper.ts") : join(repo, "extensions/shells.ts");
		const cli = [
			"--offline",
			...(probeFirst ? [join(repo, "test/shells/probe.ts"), ext] : [ext, join(repo, "test/shells/probe.ts")]).flatMap((path) => ["-e", path]),
			...(droid ? ["-e", resolve(repo, "../pi-droid-ui/extensions/droid-ui/index.ts")] : []),
			"--model",
			model,
			...args,
		];
		const c = spawn(pty ? "python3" : "pi", pty ? [join(repo, "test/shells/tui-pty.py"), "pi", ...cli] : cli, {
			env: { ...env, ...(childMode ? { PI_SUBAGENT_CHILD: "1" } : {}) },
			cwd: paths.cwd,
			stdio: ["pipe", "pipe", "pipe"],
		});
		processes.add(c);
		c.once("close", () => processes.delete(c));
		c.stdin.on("error", () => {});
		return c;
	}
	async function cleanup() {
		for (const p of processes) p.stdin.end();
		try {
			await until(() => processes.size === 0, "test pis to exit", 12000);
			await until(() => !ownCwds(root).length, "no test pi, group host or job", 7000);
			assert.deepEqual(
				readdirSync(paths.tmp).filter((f) => f.startsWith("pi-shells-")),
				[],
				"no shell log directories",
			);
		} finally {
			for (const p of processes) if (p.exitCode === null && p.signalCode === null) p.kill("SIGTERM");
			// pidfd plus two fresh sandbox markers: no unrelated process can receive a teardown signal.
			await stopSandboxRunners(paths.subroot);
			await until(() => !ownCwds(root).length, "sandbox process cleanup", 7000);
			rmSync(root, { recursive: true, force: true });
			assert.ok(!existsSync(root));
		}
	}
	return {
		root,
		...paths,
		launch,
		cleanup,
		events: () =>
			readFileSync(join(root, "events"), "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((l) => JSON.parse(l)),
		gate: (name) => writeFileSync(join(paths.cwd, name), ""),
		reset: (name) => rmSync(join(paths.cwd, name), { force: true }),
	};
}
export function rpc(box, options) {
	const c = box.launch(["--mode", "rpc"], options),
		records = [],
		errors = [];
	let id = 0,
		stderr = "";
	createInterface({ input: c.stdout }).on("line", (line) => {
		let r;
		try {
			r = JSON.parse(line);
		} catch {
			return;
		}
		records.push(r);
		if (r.type === "extension_error") errors.push(r);
		if (process.env.SHELLS_TEST_VERBOSE && r.type !== "message_update") console.log("   pi>", line.slice(0, 220));
	});
	c.stderr.on("data", (b) => (stderr += b));
	const wait = (fn, label, ms = 12000) =>
		until(
			() => {
				if (errors.length) throw Error(JSON.stringify(errors));
				if (c.exitCode !== null || c.signalCode) throw Error(`test pi exited: ${stderr.slice(-2000)}`);
				return fn();
			},
			label,
			ms,
		).catch((e) => {
			throw Error(
				`${e.message}; stderr: ${stderr.slice(-1200)}; last events: ${records
					.slice(-5)
					.map((r) => [r.type, r.error, r.message?.errorMessage, r.message?.stopReason])
					.join(";")}`,
			);
		});
	async function request(type, params = {}) {
		const n = String(++id);
		c.stdin.write(JSON.stringify({ id: n, type, ...params }) + "\n");
		const r = await wait(() => records.find((r) => r.type === "response" && r.id === n), type, 30000);
		assert.equal(r.success, true, r.error);
		return r.data;
	}
	const prompt = (message) => request("prompt", { message });
	const settled = (mark, ms = 12000) => wait(() => records.slice(mark).find((r) => r.type === "agent_settled"), "settlement", ms);
	async function call(args, error = false) {
		const mark = records.length;
		await prompt(`job ${JSON.stringify(args)}`);
		await settled(mark);
		const r = records.slice(mark).find((r) => r.type === "tool_execution_end" && r.toolName === "shell_job");
		assert.ok(r, "tool executed");
		assert.equal(r.isError, error, JSON.stringify(r.result));
		return error ? r.result.content[0].text : JSON.parse(r.result.content[0].text);
	}
	async function close() {
		c.stdin.end();
		await until(() => c.exitCode !== null || c.signalCode, "pi EOF", 12000);
		assert.equal(c.exitCode, 0, stderr);
	}
	return { pid: c.pid, records, request, prompt, call, settled, wait, close, mark: () => records.length };
}
