// Real pi, real Anthropic Messages proxy, disposable conversations. Only counters and safe reasons escape.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { startFakeHub } from "../remote-control/fake-hub.mjs";
import { CONFIG_FILE } from "../../lib/idle-compact/settings.ts";

const root = resolve(import.meta.dirname, "../..");
const model = process.env.IDLE_COMPACT_E2E_MODEL || "cliproxy/claude-haiku-4-5-20251001";
const thinking = process.env.IDLE_COMPACT_E2E_THINKING || "off";
const measure = !!process.env.IDLE_COMPACT_E2E_MODEL || !!process.env.IDLE_COMPACT_E2E_THINKING;
const afterMinutes = 0.15;
// Even the last real prompt records activity, so a short trial timer waits a minute.
const quietMs = 60_000;
const dispatchTimeout = quietMs + 15_000;
const rows = Array.from({ length: 84 }, (_, i) =>
	`Station ${i + 1}: The imaginary observatory team catalogued amber windows, copper gears, a folded canvas, two empty parcels, and a violet survey marker. At dawn the supervisor compared inventory slips, charted a detour, and reserved the spare signal lamp.`).join("\n");
class ScenarioError extends Error {}
const check = (condition, label) => { if (!condition) throw new ScenarioError(label); };

function startPi(agent, cwd, file, scenario) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
		!name.startsWith("PI_RC") && !name.startsWith("PI_SUBAGENT") && name !== "PI_CACHE_RETENTION"));
	const tui = scenario === "slow-before" || scenario === "slow-after";
	const idle = "extensions/idle-compact.ts", slow = "test/idle-compact/slow-compact.ts";
	const extensions = ["extensions/cliproxyapi.ts", "extensions/remote-control.ts", "test/idle-compact/probe.ts",
		...(scenario === "slow-before" ? [slow, idle] : scenario === "slow-after" || scenario === "panel" ? [idle, slow] : [idle])];
	const args = [...(tui ? ["--tui-mode", "regular"] : ["--mode", "rpc"]), "--model", model, "--thinking", thinking,
		"--no-approve", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes",
		"--tools", "idle_fixture", "--rc", ...extensions.flatMap(path => ["-e", join(root, path)])];
	const child = spawn(tui ? "python3" : "pi", tui ? [join(root, "test/remote-control/tui-pty.py"), "pi", ...args] : args, {
		cwd, env: { ...env, PI_CODING_AGENT_DIR: agent, PI_SKIP_VERSION_CHECK: "1", IDLE_COMPACT_E2E_METRICS: file },
		stdio: ["pipe", tui ? "ignore" : "pipe", "ignore"],
	});
	const responses = new Map();
	let status, exited = false, badEvent = false, seq = 0, nativeCompactions = 0;
	const closed = new Promise(done => child.once("close", () => { exited = true; done(); }));
	child.once("error", () => { badEvent = true; });
	child.stdin.on("error", () => {});
	if (child.stdout) createInterface({ input: child.stdout }).on("line", line => {
		let r;
		try { r = JSON.parse(line); } catch { return; }
		if (r.type === "response") responses.set(r.id, r);
		if (r.type === "compaction_start") nativeCompactions++;
		if (r.type === "extension_error") badEvent = true;
		if (r.type === "extension_ui_request" && r.method === "notify" && r.message?.startsWith("Idle compaction: ")) status = r.message;
	});
	async function until(fn, label, ms = measure ? 320_000 : 40_000) {
		const end = Date.now() + ms;
		do {
			check(!badEvent && !exited, "pi exited or reported an extension error");
			const value = fn();
			if (value) return value;
			await delay(15);
		} while (Date.now() < end);
		throw new ScenarioError(`${label} timed out`);
	}
	async function request(type, data) {
		const id = String(++seq);
		child.stdin.write(JSON.stringify({ id, type, ...data }) + "\n");
		const reply = await until(() => responses.get(id), type);
		responses.delete(id);
		check(reply.success, `${type} RPC refused`);
		return reply.data;
	}
	const list = type => (existsSync(file) ? readFileSync(file, "utf8").split("\n").slice(0, -1) : [])
		.map(line => JSON.parse(line)).filter(m => m.type === type);
	const metric = (type, match = () => true, ms) => until(() => list(type).find(match), type, ms);
	const prompt = async message => check((await request("prompt", { message }))?.disposition === "started", "prompt must start normally");
	async function turn(submit) {
		const before = list("settled").length, n = list("turn").length;
		await submit();
		await until(() => list("settled").length > before, "settle");
		const outcome = list("turn")[n];
		check(outcome?.stop === "stop", `real turn did not stop normally (${outcome?.stop ?? "no reply"})`);
		return outcome;
	}
	return { request, prompt, turn, metric, list, until, nativeCompactions: () => nativeCompactions,
		type: text => child.stdin.write(text), async status(submit = () => request("prompt", { message: "/idle-compact" })) {
		status = undefined;
		await submit();
		return until(() => status, "idle compaction status", 5_000);
	}, async stop() {
		child.stdin.end();
		const term = setTimeout(() => child.kill("SIGTERM"), 2_000);
		const hard = setTimeout(() => child.kill("SIGKILL"), 7_000);
		try { await closed; } finally { clearTimeout(term); clearTimeout(hard); }
	} };
}

async function history(file, expectedUsers = []) {
	const compacted = [], users = [];
	let assistants = 0;
	const lines = createInterface({ input: createReadStream(file) });
	for await (const line of lines) {
		const entry = JSON.parse(line);
		if (entry.type === "compaction") compacted.push({ id: entry.id, fromHook: entry.fromHook, usage: entry.usage });
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant") assistants++;
		if (entry.message.role === "user") {
			const content = entry.message.content;
			const text = typeof content === "string" ? content : content.filter(c => c.type === "text").map(c => c.text).join("");
			users.push(expectedUsers.indexOf(text));
		}
	}
	return { compacted, assistants, users };
}

async function scenario(kind) {
	const sandbox = mkdtempSync(join(tmpdir(), "idle-compact-e2e-"));
	const agent = join(sandbox, "agent"), cwd = join(sandbox, "cwd"), metrics = join(sandbox, "metrics.jsonl");
	const tui = kind === "slow-before" || kind === "slow-after";
	let pi, hub;
	try {
		mkdirSync(agent);
		mkdirSync(cwd);
		hub = await startFakeHub({ features: [] });
		const deviceId = "d_test", token = randomUUID();
		hub.devices.set(deviceId, { token, name: "Idle compact fixture" });
		writeFileSync(join(agent, "remote-control.json"), JSON.stringify({ hubUrl: hub.url, deviceId, token }), { mode: 0o600 });
		writeFileSync(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false, ...(kind === "small" ? {} : { keepRecentTokens: 8 }) },
			cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } } }));
		writeFileSync(join(agent, CONFIG_FILE), JSON.stringify({ enabled: false, afterMinutes, minTokens: 4_096 }));
		pi = startPi(agent, cwd, metrics, kind);
		check((await pi.metric("ready")).anthropic, "selected model did not register as Anthropic Messages");
		await hub.waitFor(f => f.t === "snapshot", 15_000, "initial hub snapshot");
		const panelPrompt = async text => check((await hub.cmd({ t: "prompt", text })).ok, "panel prompt refused");
		const submit = tui ? panelPrompt : pi.prompt;
		const seed = `Notebook ${randomUUID()}. Goal: stage an imaginary observatory exhibit. Confirm the signal lamp. Reply only OK.\n${rows}`;
		const keep = "This is a short keep marker. Reply only OK.";
		const owner = "The owner returned. Reply only OK.";
		const first = await pi.turn(() => submit(seed));
		check(first.cacheWrite1h === first.cacheWrite && first.cacheWrite >= 4_096, "first turn lacked a qualifying one-hour cache write");
		if (tui) await panelPrompt("/idle-compact on");
		else await pi.request("prompt", { message: "/idle-compact on" });
		const before = await pi.turn(() => submit(keep));
		check(before.cacheRead >= 4_096, "second turn did not read the warm cache");
		check(pi.list("request").length === 2 || pi.list("request").length === 3 && measure, "expected two real requests before idle replay");
		const sessionFile = tui ? (() => {
			const dir = join(agent, "sessions");
			const files = readdirSync(dir, { recursive: true }).filter(f => f.endsWith(".jsonl"));
			check(files.length === 1, "expected one test session");
			return join(dir, files[0]);
		})() : (await pi.request("get_state")).sessionFile;
		hub.mark();
		if (kind === "small") {
			await delay(quietMs + 500);
			check(/no timer.*not committed: nothing to compact yet/.test(await pi.status()), "small session did not finish its timer with the preflight skip");
			check(pi.list("request").length === 2, "small session sent a summary request");
			check(!pi.nativeCompactions() && !pi.list("compact-failed").length && !(await history(sessionFile)).compacted.length,
				"small session attempted native compaction");
			check(!pi.list("tool-call").length, "fixture must not dispatch tools");
			console.log("PASS small: no summary request and no native compaction attempt");
			return;
		}
		if (measure) {
			try {
				await pi.metric("request", m => m.request === 3, dispatchTimeout);
				const shape = await pi.metric("replay-shape", undefined, 3_000);
				const outcome = await pi.metric("replay-outcome");
				console.log(`Replay shape: thinking=${shape.thinking}, trailing effort marker=${shape.trailingEffort}, tools=${shape.toolCount}, max_tokens=${shape.maxTokens}; stop=${outcome.stop}, read ratio=${outcome.readRatio}, seconds=${outcome.seconds}`);
				await pi.metric("compacted", undefined, 3_000);
			} catch (error) {
				if (!(error instanceof ScenarioError)) throw error;
				throw new ScenarioError(`${error.message}; ${await pi.status()}`);
			}
		} else if (kind === "success") {
			const status = await pi.status(() => panelPrompt("/idle-compact"));
			check(/timer set for \S.*; dispatch deadline \S/.test(status), "status command did not name a timer due time and dispatch deadline");
			await pi.metric("request", m => m.request === 3, dispatchTimeout);
		} else await pi.metric("request", m => m.request === 3, dispatchTimeout);
		if (kind === "success") {
			const saved = await pi.metric("compacted");
			const afterSnapshot = await hub.waitFor(f => f.t === "snapshot" && f.items.some(i => i.sub === "compaction"), 10_000, "compaction snapshot");
			const note = await hub.waitFor(f => f.t === "add" && f.item?.title === "Idle compaction", 10_000, "idle compaction note");
			check(hub.frames.indexOf(note) > hub.frames.indexOf(afterSnapshot), "note must follow the snapshot");
			check(/^Compacted while idle, before the prompt cache expired \([\dk]+ → [\dk]+ tokens\)/.test(note.item.text), "missing token counts in note");
			check(hub.frames.filter(f => f.t === "add" && f.item?.title === "Idle compaction").length === 1, "expected one idle compaction note");
			const { compacted } = await history(sessionFile);
			check(compacted.length === 1 && compacted[0].fromHook && saved.fromExtension && compacted[0].id === saved.id, "missing extension compaction in session file");
			const { input, cacheRead, cacheWrite } = compacted[0].usage;
			const total = input + cacheRead + cacheWrite, ratio = cacheRead / total;
			check(ratio >= 0.8, "summary did not read at least 80% from the cache");
			check(pi.list("request").length === 3, "compaction must make exactly one extra model request");
			const after = await pi.turn(() => pi.prompt("New turn after the idle wait. Reply only OK."));
			check(after.input < before.input / 2, "next turn input must be much smaller");
			check(pi.list("request").length === 4, "next real turn must make one request");
			console.log(`PASS idle compaction${measure ? "" : " after /idle-compact named a due time"}: ${cacheRead}/${total} cached (${(100 * ratio).toFixed(2)}%); real input ${before.input} → ${after.input} tokens; one extra model request`);
		} else {
			if (kind !== "replay") await pi.metric("slow-enter");
			const next = await pi.turn(() => kind === "panel" ? panelPrompt(owner) : tui ? pi.type(`${owner}\r`) : pi.prompt(owner));
			if (kind === "replay") await pi.metric("abort", m => m.request === 3);
			else {
				await pi.metric("slow-aborted");
				const failure = await pi.metric("compact-failed", m => m.aborted);
				check(failure.fromExtension === (kind !== "slow-before"), "slow hook ran on the wrong side of idle-compact");
			}
			check(next.input >= before.input / 2, "interrupted session lost its context");
			check(pi.list("request").length === 4, "expected a detached attempt and one normal request");
			const saved = await history(sessionFile, [seed, keep, owner]);
			check(!pi.list("compacted").length && !saved.compacted.length, "interrupted replay must not compact");
			check(saved.users.join() === "0,1,2" && saved.assistants === 3, "the three original turns must remain intact");
			check(!hub.since().some(f => f.t === "snapshot" || f.item?.title === "Idle compaction"), "interruption must not publish a compaction result");
			console.log(`PASS ${kind}: owner prompt ran with no compaction and all three turns intact`);
		}
		check(!hub.frames.some(f => f.status === "compacting"), "no compacting status may reach the hub");
		check(!pi.list("tool-call").length, "fixture must not dispatch tools");
	} finally {
		try { await pi?.stop(); await hub?.stop(); }
		finally { rmSync(sandbox, { recursive: true, force: true }); }
	}
}

try {
	const scenarios = measure ? ["success"] : ["small", "success", "replay", "slow-before", "slow-after", "panel"];
	for (const kind of scenarios) await scenario(kind);
	console.log(`${scenarios.length} idle-compact end-to-end scenarios passed.`);
} catch (err) {
	// Never echo provider errors, RPC frames, prompts, session files or credentials.
	console.error(`idle-compact e2e failed: ${err instanceof ScenarioError ? err.message : "sandbox, hub or session assertion"}`);
	process.exitCode = 1;
}
