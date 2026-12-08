// Real Pi with scratch config and a loopback-only hub; no provider turn is needed.
// Run with node --test test/remote-control/dialog-proof.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { saveConfig } from "../../lib/remote-control/config.ts";
import { HostedChild, hostedEnv } from "../../lib/remote-daemon/child.mjs";
import { startFakeHub } from "./fake-hub.mjs";

const extension = resolve(import.meta.dirname, "../../extensions/remote-control.ts");
const probe = join(import.meta.dirname, "fixtures/dialog-probe.ts");
const nodeOptions = "--import=data:text/javascript,delete%20process.env.PI_MANAGED_INSTALL_ROOT";
const dialogState = (hub, title) => hub.waitFor(f => f.t === "state" && f.dialog?.title === title, 8000, title).then(f => f.dialog);
const dialogAnswer = (hub, id, answer) => hub.cmd({ t: "dialog_answer", id, ...answer }, 5000);

async function until(fn, label, ms = 8000) {
	const end = Date.now() + ms;
	do {
		const result = fn();
		if (result) return result;
		await sleep(20);
	} while (Date.now() < end);
	assert.fail(`timeout waiting for ${label}`);
}

async function fixture(t, { probeFirst = false } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-dialog-proof-"));
	const dir = join(root, "agent");
	mkdirSync(dir);
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const deviceId = "d_0123456789ab", token = "loopback-test-token";
	const devices = new Map([[deviceId, { token }]]);
	const f = { hub: await startFakeHub({ devices }), devices, root, dir };
	t.after(() => f.hub.stop());
	saveConfig(join(dir, "remote-control.json"), { version: 1, hubUrl: f.hub.url, deviceId, token, autoEnable: false });
	const extensions = probeFirst ? [probe, extension] : [extension, probe];
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "loopback", defaultModel: "local", quietStartup: true, extensions }));
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { loopback: {
		baseUrl: `${f.hub.url}/v1`, api: "openai-completions", apiKey: "fixture-only", models: [{ id: "local" }],
	} } }));
	const log = join(dir, "proof.log");
	f.events = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
	f.env = { ...process.env, HOME: root, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", NODE_OPTIONS: nodeOptions, PI_DIALOG_PROBE_LOG: log };
	return f;
}

function rpcChild(f, resume) {
	return new HostedChild({ pi: "pi", env: hostedEnv(f.env, f.dir), cwd: f.root, folder: "fixture", resume });
}

const auth = hub => hub.waitFor(f => f.t === "auth");
const snap = hub => hub.waitFor(f => f.t === "snapshot");

test("real hosted pi offers a dialog opened before the hub connects, queues simultaneous dialogs and expires them", { timeout: 25_000 }, async t => {
	const f = await fixture(t);
	const port = f.hub.port;
	await f.hub.stop();
	const child = rpcChild(f);
	try {
		await child.ready;
		child.write({ id: "offline-test", type: "prompt", message: "/dialog-proof large" });
		await until(() => [...child.dialogs.values()].find(d => d.acked), "child IPC acknowledgement while the hub is stopped");
		const hub = f.hub = await startFakeHub({ port, devices: f.devices });
		const logon = await auth(hub);
		assert.ok(logon.session.caps.includes("dialogs"));
		assert.ok(!("dialog" in logon.state), "dialog stays out of the 64 KiB auth frame");
		await snap(hub);
		const offline = await dialogState(hub, "Offline dialog");
		assert.ok(Buffer.byteLength(JSON.stringify(offline)) > 64 * 1024);
		const answer = offline.options[99];
		assert.deepEqual((await dialogAnswer(hub, offline.id, { value: answer })).data, {});
		assert.equal((await until(() => f.events().find(e => e.mode === "large"), "offline result")).result, answer);
		assert.equal((await hub.cmd({ t: "clone" })).error, "empty");

		hub.mark();
		assert.equal((await hub.cmd({ t: "prompt", text: "/dialog-proof stack" })).ok, true);
		const { dialog: oldest } = await hub.waitFor(fr => fr.t === "state" && fr.dialog?.title === "Oldest" && fr.dialog.more === 1);
		assert.equal((await dialogAnswer(hub, oldest.id, { value: "not in the options" })).error, "bad_request");
		assert.equal((await dialogAnswer(hub, oldest.id, { value: "two" })).ok, true);
		const second = await dialogState(hub, "Second");
		assert.equal(second.more, 0);
		assert.equal((await dialogAnswer(hub, second.id, { cancelled: true })).ok, true);
		assert.deepEqual((await until(() => f.events().find(e => e.mode === "stack"), "simultaneous results")).result, ["two", false]);
		assert.deepEqual(f.events().filter(e => e.title === "Oldest").map(e => e.type), ["ui_prompt_start", "ui_prompt_end"]);
		assert.ok(!f.events().some(e => e.title === "Second"), "pi still coalesces the native events");

		hub.mark();
		assert.equal((await hub.cmd({ t: "prompt", text: "/dialog-proof timed" })).ok, true);
		const timed = await dialogState(hub, "Expires");
		assert.ok(timed.expiresAt > Date.now());
		await hub.waitFor(f => f.t === "state" && f.dialog === null);
		assert.equal((await dialogAnswer(hub, timed.id, { value: "too late" })).error, "gone");
		assert.equal((await until(() => f.events().find(e => e.mode === "timed"), "native timeout result")).result, null);
		assert.equal(child.dialogs.size, 0);
		assert.ok(!hub.requests.some(r => r.path === "/v1/chat/completions"));
	} finally { await child.stop(); }
});

test("real hosted pi offers an IPC open before Pi Remote handles ui_prompt_start", { timeout: 25_000 }, async t => {
	const f = await fixture(t, { probeFirst: true });
	const { hub } = f;
	const child = rpcChild(f);
	try {
		await child.ready;
		await snap(hub);
		hub.mark();
		child.write({ id: "early-test", type: "prompt", message: "/dialog-proof early" });
		const dialog = await dialogState(hub, "Early hosted dialog");
		assert.ok(f.events().some(e => e.type === "ui_prompt_start" && e.title === dialog.title));
		assert.ok(!hub.since().some(f => f.t === "state" && f.waiting), "the earlier start handler is still waiting for the native answer");
		assert.equal((await dialogAnswer(hub, dialog.id, { value: "early answer" })).ok, true);
		assert.equal((await until(() => f.events().find(e => e.mode === "early"), "early native result")).result, "early answer");
		await hub.waitFor(f => f.t === "state" && f.waiting === null && f.dialog === null);
	} finally { await child.stop(); }
});

test("real hosted pi cancels pending native dialogs across reload and offers new ones after rebind", { timeout: 25_000 }, async t => {
	const f = await fixture(t);
	const { hub } = f;
	const child = rpcChild(f);
	try {
		await child.ready;
		await snap(hub);
		hub.mark();
		child.write({ id: "pending-test", type: "prompt", message: "/dialog-proof reload pending" });
		const { dialog: old } = await hub.waitFor(f => f.t === "state" && f.dialog?.title === "Pending input across reload" && f.dialog.more === 1);
		hub.mark();
		child.write({ id: "reload-test", type: "prompt", message: "/dialog-proof reload now" });
		await auth(hub);
		await snap(hub);
		assert.deepEqual((await until(() => f.events().find(e => e.mode === "reload pending"), "native results across reload")).result, [null, false]);
		assert.equal(child.dialogs.size, 0);
		assert.equal((await dialogAnswer(hub, old.id, { value: "late" })).error, "gone");

		hub.mark();
		assert.equal((await hub.cmd({ t: "prompt", text: "/dialog-proof Rebound dialog" })).ok, true);
		const dialog = await dialogState(hub, "Rebound dialog");
		assert.equal((await dialogAnswer(hub, dialog.id, { value: "panel choice" })).ok, true);
		assert.equal((await until(() => f.events().find(e => e.mode === "Rebound dialog"), "native result after reload")).result, "panel choice");
	} finally { await child.stop(); }
});

test("real pi 1.8.0 TUI: panel closes a native select; terminal-first gives gone; /rc unpair is not offered", { timeout: 25_000 }, async t => {
	const f = await fixture(t);
	const { hub } = f;
	const child = spawn("python3", [join(import.meta.dirname, "tui-pty.py"), "--capture", "pi", "--no-approve", "--tui-mode", "regular", "--rc"], {
		cwd: f.root, env: { ...f.env, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "pipe"],
	});
	const exited = once(child, "exit");
	let output = "";
	child.stdout.on("data", chunk => { output = (output + chunk.toString()).slice(-32000); });
	child.stderr.on("data", chunk => { output = (output + chunk.toString()).slice(-32000); });
	child.stdin.on("error", () => {});
	const key = data => child.stdin.write(data);
	const type = text => key(`${text}\r`);
	try {
		const logon = await auth(hub);
		assert.equal(logon.session.piVersion, "1.8.0");
		assert.ok(logon.session.caps.includes("dialogs"));
		await snap(hub);
		await until(() => output.includes("rc ●"), "connected TUI footer");
		hub.mark();
		type("/dialog-proof Panel wins");
		const first = await dialogState(hub, "Panel wins");
		await until(() => output.includes("Panel wins") && output.includes("panel choice"), "visible native select");
		assert.equal((await hub.cmd({ t: "clone" })).error, "busy");
		assert.deepEqual((await dialogAnswer(hub, first.id, { value: "panel choice" })).data, {});
		await hub.waitFor(f => f.t === "state" && f.waiting === null && f.status === "idle");
		assert.equal((await until(() => f.events().find(e => e.mode === "Panel wins"), "panel result")).result, "panel choice");
		assert.deepEqual(f.events().filter(e => e.title === "Panel wins").map(e => e.type), ["ui_prompt_start", "ui_prompt_end"]);

		// Typing the next command proves the select released terminal focus after the panel answered.
		hub.mark();
		type("/dialog-proof Terminal wins");
		const second = await dialogState(hub, "Terminal wins");
		await until(() => output.includes("Terminal wins"), "second select takes focus");
		key("\r");
		await hub.waitFor(f => f.t === "state" && f.dialog === null);
		assert.equal((await dialogAnswer(hub, second.id, { value: "panel choice" })).error, "gone");
		assert.equal((await until(() => f.events().find(e => e.mode === "Terminal wins"), "local result")).result, "terminal choice");

		hub.mark();
		type("/rc unpair");
		await hub.waitFor(f => f.t === "state" && f.waiting?.title === "Unpair this device?");
		await until(() => output.includes("Unpair this device?"), "native /rc confirm");
		key("\x1b");
		await hub.waitFor(f => f.t === "state" && f.waiting === null && f.status === "idle");
		assert.ok(!hub.since().some(f => f.dialog), "the private /rc dialog was not offered");
		assert.ok(!hub.requests.some(r => r.path === "/unpair" || r.path === "/v1/chat/completions"));
	} catch (err) {
		t.diagnostic(JSON.stringify(output.slice(-5000)));
		throw err;
	} finally {
		child.stdin.end();
		await exited;
	}
});

test("real hosted pi: clone replaces the session at its current leaf and replies with {}", { timeout: 20_000 }, async t => {
	const f = await fixture(t);
	const timestamp = new Date().toISOString();
	const sessionId = "dialog-clone-source";
	const bucket = join(f.dir, "sessions", `--${f.root.slice(1).replaceAll("/", "-")}--`);
	mkdirSync(bucket, { recursive: true });
	const file = join(bucket, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
	const text = text => [{ type: "text", text }];
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	writeFileSync(file, [
		{ type: "session", version: 3, id: sessionId, timestamp, cwd: f.root },
		{ type: "message", id: "00000001", parentId: null, timestamp,
			message: { role: "user", content: text("saved question"), timestamp: Date.now() } },
		{ type: "message", id: "00000002", parentId: "00000001", timestamp,
			message: { role: "assistant", content: text("leaf answer"), timestamp: Date.now(),
				api: "openai-completions", provider: "loopback", model: "local", usage, stopReason: "stop" } },
	].map(e => JSON.stringify(e)).join("\n") + "\n");
	const child = rpcChild(f, { sessionId, file });
	try {
		await child.ready;
		await snap(f.hub);
		const leaf = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1));
		f.hub.mark();
		const response = await f.hub.cmd({ t: "clone" }, 6000);
		assert.equal(response.ok, true, response.error);
		assert.deepEqual(response.data, {});
		const childAuth = await auth(f.hub);
		assert.notEqual(childAuth.session.id, sessionId);
		assert.deepEqual(childAuth.session.parent, { sessionId, entryId: leaf.id });
		const snapshot = await snap(f.hub);
		assert.ok(snapshot.items.some(item => item.id === "00000002"), "the assistant answer survived the clone");
		const current = await child.currentSession();
		assert.equal(current.sessionId, childAuth.session.id);
		assert.ok(readFileSync(current.file, "utf8").includes(`\"id\":\"${leaf.id}\"`), "the native leaf survived the clone");
		assert.ok(!f.hub.requests.some(r => r.path === "/v1/chat/completions"));
	} finally { await child.stop(); }
});
