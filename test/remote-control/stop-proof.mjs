// Real pi on a loopback-only model: node --test test/remote-control/stop-proof.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { saveConfig } from "../../lib/remote-control/config.ts";
import { HostedChild, hostedEnv } from "../../lib/remote-daemon/child.mjs";
import { startFakeHub } from "./fake-hub.mjs";

const stopToken = "b".repeat(32);
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const image = { data: png, mimeType: "image/png" };
const replayText = "steer image\n\nsteer second\n\nfollow last";
const firstTemplate = "steer image\n\nfirst paragraph";
const secondTemplate = "steer second\n\nsecond paragraph";
const omittedImages = "5 images from the waiting messages could not be resent";
const probe = join(import.meta.dirname, "fixtures/pending-stop-probe.ts");
const extension = resolve(import.meta.dirname, "../../extensions/remote-control.ts");
const nodeOptions = "--import=data:text/javascript,delete%20process.env.PI_MANAGED_INSTALL_ROOT";
const textOf = content => typeof content === "string" ? content : content.filter(p => p.type === "text").map(p => p.text).join("");
const userMessages = body => body.messages.filter(m => m.role === "user");

async function until(fn, label, ms = 6000) {
	const end = Date.now() + ms;
	do {
		const result = fn();
		if (result) return result;
		await sleep(20);
	} while (Date.now() < end);
	assert.fail(`timeout waiting for ${label}`);
}

async function fixture(t, { attach = false, rejectReplay = false, maxPerMessage } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-stop-proof-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const requests = [];
	const server = createServer(async (req, res) => {
		if (req.url !== "/v1/chat/completions" || req.method !== "POST") return res.writeHead(404).end();
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		requests.push(body);
		if (rejectReplay && requests.length > 1) {
			return res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "fixture refuses replay" } }));
		}
		const part = (delta, finish_reason) => `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 0, model: "local", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(part({ role: "assistant", content: "fixture" }, null));
		if (requests.length > 1) res.end(part({}, "stop") + "data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.closeAllConnections(); server.close(); });
	let hub;
	if (attach) {
		const deviceId = "d_0123456789ab", token = "loopback-test-token";
		hub = await startFakeHub({ devices: new Map([[deviceId, { token }]]), features: ["shells", "files", "stop_replay", "model_defaults"] });
		t.after(() => hub.stop());
		saveConfig(join(dir, "remote-control.json"), { version: 1, hubUrl: hub.url, deviceId, token, autoEnable: false });
	}
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { loopback: {
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "fixture-only",
		models: [{ id: "local", input: ["text", "image"], inputLimits: maxPerMessage ? { images: { maxPerMessage } } : undefined },
			{ id: "alternative", reasoning: true }],
	} } }));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "loopback", defaultModel: "local", steeringMode: "one-at-a-time",
		quietStartup: true, extensions: [probe, extension] }));
	mkdirSync(join(dir, "prompts"));
	writeFileSync(join(dir, "prompts/pending-image.md"), "steer image");
	writeFileSync(join(dir, "prompts/pending-first.md"), firstTemplate);
	writeFileSync(join(dir, "prompts/pending-second.md"), secondTemplate);
	const log = join(dir, "probe.log");
	const env = { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_RC: "0", NODE_OPTIONS: nodeOptions,
		PENDING_STOP_PROBE: log, PENDING_STOP_IMAGE: png };
	const events = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
	return { dir, env, requests, hub, events };
}

async function assertReplay({ requests, events, hub }, expectedText = replayText) {
	assert.equal(requests.length, 2, "exactly one provider request after Stop");
	const users = userMessages(requests[1]);
	assert.deepEqual(users.map(m => textOf(m.content)), ["hold", expectedText], "exactly one new user message");
	assert.deepEqual(users[1].content.filter(part => part.type === "image_url").map(part => part.image_url.url), [`data:image/png;base64,${png}`]);

	const file = events().find(e => e.session)?.session;
	assert.ok(file, "pi reports a session file");
	const entries = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
	const nativeUsers = entries.filter(e => e.type === "message" && e.message.role === "user");
	assert.deepEqual(nativeUsers.map(e => textOf(e.message.content)), ["hold", expectedText]);
	assert.deepEqual(nativeUsers[1].message.content, [{ type: "text", text: expectedText }, { type: "image", ...image }]);
	if (hub) {
		const bubble = await hub.waitFor(frame => frame.t === "add" && frame.item.k === "user" && frame.item.text === expectedText);
		assert.equal(bubble.item.id, nativeUsers[1].id, "the panel gets the native user entry ID");
	}
}

test("real hosted RPC: panel Stop sends one native user message with the expanded template and its image", async t => {
	const f = await fixture(t, { attach: true });
	const child = new HostedChild({ pi: "pi", env: hostedEnv(f.env, f.dir), cwd: f.dir, folder: "fixture", idleMs: 30000 });
	try {
		await child.ready;
		await f.hub.waitFor(frame => frame.t === "snapshot");
		const cmd = async c => {
			const reply = await f.hub.cmd(c, 5000);
			assert.equal(reply.ok, true, reply.error);
		};
		await cmd({ t: "prompt", text: "hold" });
		await until(() => f.requests[0], "first provider request");
		await cmd({ t: "prompt", text: "follow last", mode: "followUp" });
		await cmd({ t: "prompt", text: "/pending-image", images: [image] });
		await cmd({ t: "prompt", text: "steer second" });
		const queued = await f.hub.waitFor(frame => frame.t === "state" && frame.queued === 3);
		assert.deepEqual(queued.pending.map(({ mode, text, images }) => ({ mode, text, images })), [
			{ mode: "steer", text: "/pending-image", images: 1 }, { mode: "steer", text: "steer second", images: 0 }, { mode: "followUp", text: "follow last", images: 0 },
		]);
		f.hub.mark();
		await cmd({ t: "abort", replay: stopToken });
		await f.hub.waitFor(frame => frame.t === "replayed" && frame.replay === stopToken);
		await f.hub.waitFor(frame => frame.t === "state" && frame.queued === 0 && frame.pending?.length === 0);
		await until(() => f.events().filter(e => e.settled).length === 2, "old run and replay settle");
		await assertReplay(f);
	} finally { await child.stop(); }
});

test("real hosted RPC: failed replay publishes a Waiting messages not sent note", async t => {
	const f = await fixture(t, { attach: true, rejectReplay: true });
	const child = new HostedChild({ pi: "pi", env: hostedEnv(f.env, f.dir), cwd: f.dir, folder: "fixture", idleMs: 30000 });
	try {
		await child.ready;
		await f.hub.waitFor(frame => frame.t === "snapshot");
		assert.equal((await f.hub.cmd({ t: "prompt", text: "hold" })).ok, true);
		await until(() => f.requests[0], "first provider request");
		assert.equal((await f.hub.cmd({ t: "prompt", text: "preserve this" })).ok, true);
		await f.hub.waitFor(frame => frame.t === "state" && frame.queued === 1);
		assert.equal((await f.hub.cmd({ t: "abort" })).ok, true);
		const failure = await f.hub.waitFor(frame => frame.t === "add" && frame.item.title === "Waiting messages not sent");
		assert.equal(failure.item.sub, "info");
		assert.equal(failure.item.text, "preserve this");
		assert.equal(f.requests.length, 2);
	} finally { await child.stop(); }
});

test("real hosted RPC: an image-only waiter over the cache budget produces two notes and no replay", async t => {
	const f = await fixture(t, { attach: true });
	const child = new HostedChild({ pi: "pi", env: hostedEnv(f.env, f.dir), cwd: f.dir, folder: "fixture", idleMs: 30000 });
	try {
		await child.ready;
		await f.hub.waitFor(frame => frame.t === "snapshot");
		assert.equal((await f.hub.cmd({ t: "prompt", text: "hold" })).ok, true);
		await until(() => f.requests[0], "first provider request");
		assert.equal((await f.hub.cmd({ t: "prompt", text: "", images: Array(5).fill(image) })).ok, true);
		const queued = await f.hub.waitFor(frame => frame.t === "state" && frame.queued === 1);
		assert.equal(queued.pending[0].text, "");
		assert.equal(queued.pending[0].images, 5);
		f.hub.mark();
		assert.equal((await f.hub.cmd({ t: "abort" })).ok, true);
		await f.hub.waitFor(frame => frame.t === "state" && frame.queued === 0 && frame.pending?.length === 0);
		const omission = await f.hub.waitFor(frame => frame.t === "add" && frame.item.title === "Images not resent");
		assert.deepEqual({ k: omission.item.k, sub: omission.item.sub, text: omission.item.text }, { k: "note", sub: "info", text: omittedImages });
		await f.hub.waitFor(frame => frame.t === "add" && frame.item.title === "Waiting messages not sent");
		assert.equal(f.requests.length, 1);
	} finally { await child.stop(); }
});

async function terminalStop(t, attach) {
	const f = await fixture(t, { attach });
	const child = spawn("python3", [join(import.meta.dirname, "tui-pty.py"), "--capture", "pi", "--no-approve", "--tui-mode", "regular"], {
		cwd: f.dir, env: { ...f.env, PI_RC: attach ? "1" : "0", TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "pipe"],
	});
	const exited = once(child, "exit");
	let output = "";
	child.stdout.on("data", chunk => { output += chunk.toString(); });
	child.stderr.resume();
	const key = data => child.stdin.write(data);
	try {
		await until(() => output.length > 0 && f.events().some(e => e.session), "TUI ready");
		if (attach) {
			await f.hub.waitFor(frame => frame.t === "snapshot");
			const saved = await f.hub.cmd({ t: "set_default_model", provider: "loopback", id: "alternative" });
			assert.equal(saved.ok, true, saved.error);
			assert.equal(saved.data.model.id, "alternative");
			const think = await f.hub.cmd({ t: "set_default_thinking", provider: "loopback", id: "alternative", level: "low" });
			assert.equal(think.ok, true, think.error);
			assert.equal(think.data.thinking, "low");
		}
		key("hold\r");
		await until(() => f.requests[0], "first provider request");
		assert.equal(f.requests[0].model, "local", "saved default did not switch the TUI session");
		key("take this back\r");
		await until(() => output.includes("Steering: take this back"), "queued for dequeue");
		f.hub?.mark();
		key("\x1b[1;3A"); // Alt+Up
		await until(() => output.includes("Restored 1 queued message to editor"), "native dequeue");
		if (attach) await f.hub.waitFor(frame => frame.t === "state" && frame.queued === 0 && frame.pending?.length === 0);
		key(`\x15${attach ? "/pending-first unused" : "steer image"}\r`); // Ctrl+U clears the restored line.
		await until(() => output.includes("Steering: steer image"), "first steer");
		key(`${attach ? "/pending-second unused" : "steer second"}\r`);
		await until(() => output.includes("Steering: steer second"), "second steer");
		key("follow last\x1b\r"); // Alt+Enter
		await until(() => output.includes("Follow-up: follow last"), "follow-up queued");
		key("draft remains as typed");
		await until(() => output.includes("draft remains as typed"), "draft rendered");
		if (attach) {
			assert.equal((await f.hub.cmd({ t: "abort", replay: stopToken })).ok, true);
			await f.hub.waitFor(frame => frame.t === "replayed" && frame.replay === stopToken);
		} else key("\x1b");
		const settled = await until(() => f.events().filter(e => e.settled)[1], "Stop and replay settle");
		await assertReplay(f, attach ? `${firstTemplate}\n\n${secondTemplate}\n\nfollow last` : replayText);
		assert.equal(settled.editor, "draft remains as typed");
		if (attach) {
			const omission = await f.hub.waitFor(frame => frame.t === "add" && frame.item.title === "Images not resent");
			assert.equal(omission.item.sub, "info");
			assert.equal(omission.item.text, omittedImages);
			assert.match(output, /Images not resent:/, "terminal warning");
		}
	} catch (err) {
		t.diagnostic(JSON.stringify(output.slice(-3500)));
		throw err;
	} finally {
		child.stdin.end();
		await exited;
	}
}

test("real detached TUI: Esc sends all waits and preserves the draft; Alt+Up does not send", t => terminalStop(t, false));
test("real attached TUI: panel Stop replays two multiline templates and keeps the draft; Alt+Up clears the hub queue", t => terminalStop(t, true));

test("real hosted RPC: a large pending queue fits post-ready state, stays out of auth, and reports the model's replay image cap", async t => {
	const f = await fixture(t, { attach: true, maxPerMessage: 1 });
	const child = new HostedChild({ pi: "pi", env: hostedEnv(f.env, f.dir), cwd: f.dir, folder: "fixture", idleMs: 30000 });
	try {
		await child.ready;
		await f.hub.waitFor(frame => frame.t === "snapshot");
		assert.equal((await f.hub.cmd({ t: "prompt", text: "hold" })).ok, true);
		await until(() => f.requests[0], "first provider request");
		const long = "🙂".repeat(2001);
		for (let i = 0; i < 21; i++) {
			assert.equal((await f.hub.cmd({ t: "prompt", text: `${i}: ${long}`, ...(i < 2 && { images: [image] }) })).ok, true);
		}
		const queued = await f.hub.waitFor(frame => frame.t === "state" && frame.queued === 21);
		assert.equal(queued.pending.length, 20);
		assert.ok(queued.pending.every(e => [...e.text].length === 2000));

		f.hub.mark();
		f.hub.closeAll(1012);
		const auth = await f.hub.waitFor(frame => frame.t === "auth");
		assert.equal(auth.state.queued, 21);
		assert.equal("pending" in auth.state, false);
		assert.ok(Buffer.byteLength(JSON.stringify(auth)) < 64 * 1024);
		const snapshot = await f.hub.waitFor(frame => frame.t === "snapshot");
		assert.equal("pending" in snapshot, false);
		const state = await f.hub.waitFor(frame => frame.t === "state" && frame.queued === 21);
		assert.deepEqual(state.pending, queued.pending);
		const bytes = Buffer.byteLength(JSON.stringify(state));
		assert.ok(bytes > 64 * 1024 && bytes < 8 * 1024 * 1024);

		assert.equal((await f.hub.cmd({ t: "abort", replay: stopToken })).ok, true);
		const failure = await f.hub.waitFor(frame => frame.t === "add" && frame.item.title === "Waiting messages not sent");
		assert.equal(f.hub.frames.some(frame => frame.t === "replayed"), false);
		assert.match(failure.item.text, /^The selected model's per-message image limit is 1; 2 were waiting\.\n\n0: /);
		assert.equal(f.requests.length, 1);
	} finally { await child.stop(); }
});
