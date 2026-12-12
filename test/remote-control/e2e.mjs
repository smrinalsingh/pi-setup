// End-to-end test of extensions/remote-control.ts: real RPC and TUI pi against test/remote-control/fake-hub.mjs.
// Makes a handful of tiny model calls through the configured provider.
//
//   node test/remote-control/e2e.mjs [--model cliproxy/claude-haiku-4-5-20251001] [--verbose] [--only-subagents|--skip-subagents|--only-shells|--only-files|--only-rewind]
//
// Every pi starts with throwaway PI_CODING_AGENT_DIR and PI_SUBAGENTS_TEMP_ROOT. The subagent steps load the
// real pi-subagents package from ~/.pi/agent/npm, or PI_SUBAGENTS_PACKAGE, without using real sessions or runs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNS_WHILE_BUSY } from "../../lib/remote-control/slash.ts";
import { sandboxProcessEnv, sandboxSignalUnavailable, runE2eSuite, signalSandboxRunner, stopSandboxRunners } from "./subagent-sandbox.mjs";
import { startFakeHub } from "./fake-hub.mjs";
import { commands as shellCommands, foreground as shellForeground } from "../shells/fixture-commands.mjs";
import { rpc as shellRpc, sandbox as shellSandbox } from "../shells/harness.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
// A second extension with a command that has a visible effect and deterministic compactions.
const PROBE = join(REPO, "test", "remote-control", "probe-extension.ts");
const argv = process.argv.slice(2);
const MODEL = argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : "cliproxy/claude-haiku-4-5-20251001";
const VERBOSE = argv.includes("--verbose");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The attach rules read PI_RC and PI_SUBAGENT_CHILD; when this test itself runs inside a pi (sub)agent those
// leak in from the parent, so each pi starts from an environment without them and sets what a step needs.
const BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "PI_RC" && !k.startsWith("PI_SUBAGENT")));

const results = [];
const livePis = new Set();
async function stopHeldPis() {
	const held = [...livePis];
	for (const p of held) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill("SIGKILL");
	await Promise.all(held.map((p) => p.exited));
}
async function step(name, fn) {
	const t0 = Date.now();
	try {
		await fn();
		results.push({ name, ok: true });
		console.log(`  ✔ ${name} (${Date.now() - t0} ms)`);
	} catch (err) {
		results.push({ name, ok: false, err });
		console.log(`  ✖ ${name}\n      ${String(err?.stack ?? err).split("\n").slice(0, 30).join("\n      ")}`);
		throw err;
	}
}

/** pi --mode rpc child with JSONL framing (split on LF only), auto-answered dialogs and recorded UI calls. */
function startPi({ agentDir, args = [], env = {}, answers = {}, extensions = [REPO, PROBE] }) {
	const child = spawn("pi", [...extensions.flatMap((e) => ["-e", e]), "--mode", "rpc", "--model", MODEL, ...args], {
		env: { ...BASE_ENV, ...sandboxProcessEnv, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENTS_TEMP_ROOT: join(agentDir, "subroot"), ...env },
		stdio: ["pipe", "pipe", "pipe"],
		cwd: REPO,
	});
	const pi = { child, records: [], notes: [], statuses: [], errors: [], raw: "", stderr: "", waiters: new Set(), seq: 0, answers };
	let buf = Buffer.alloc(0);
	child.stdout.on("data", (chunk) => {
		pi.raw += chunk.toString("utf8");
		buf = Buffer.concat([buf, chunk]);
		let nl;
		while ((nl = buf.indexOf(0x0a)) >= 0) {
			const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
			buf = buf.subarray(nl + 1);
			if (!line.trim()) continue;
			let rec;
			try {
				rec = JSON.parse(line);
			} catch {
				continue;
			}
			pi.records.push(rec);
			if (VERBOSE && rec.type !== "message_update") console.log("    pi>", line.slice(0, 200));
			if (rec.type === "extension_error") pi.errors.push(rec);
			if (rec.type === "extension_ui_request") onUi(rec);
			for (const w of [...pi.waiters]) w();
		}
	});
	child.stderr.on("data", (c) => (pi.stderr += c.toString("utf8")));
	const exited = new Promise((r) => child.on("exit", (code) => r(code)));
	pi.exited = exited;
	livePis.add(pi);
	void exited.then(() => livePis.delete(pi));

	function onUi(rec) {
		if (rec.method === "notify") pi.notes.push(rec.message);
		else if (rec.method === "setStatus") pi.statuses.push({ key: rec.statusKey, text: rec.statusText });
		else if (rec.method === "input") write({ type: "extension_ui_response", id: rec.id, value: pi.answers.input?.shift() ?? "" });
		else if (rec.method === "confirm") write({ type: "extension_ui_response", id: rec.id, confirmed: pi.answers.confirm ?? true });
		else if (rec.method === "select" || rec.method === "editor") write({ type: "extension_ui_response", id: rec.id, cancelled: true });
	}
	function write(obj) {
		child.stdin.write(JSON.stringify(obj) + "\n");
	}
	pi.until = (check, ms = 60_000, label = "pi condition") =>
		new Promise((resolve, reject) => {
			const v = check();
			if (v) return resolve(v);
			const w = () => {
				const x = check();
				if (x) {
					clearTimeout(t);
					pi.waiters.delete(w);
					resolve(x);
				}
			};
			const t = setTimeout(() => {
				pi.waiters.delete(w);
				reject(new Error(`timeout: ${label}`));
			}, ms);
			pi.waiters.add(w);
		});
	pi.request = (cmd, ms = 60_000) => {
		const id = `q${++pi.seq}`;
		write({ ...cmd, id });
		return pi.until(() => pi.records.find((r) => r.type === "response" && r.id === id), ms, `response to ${cmd.type}`);
	};
	/** Runs an RPC prompt (extension commands are dispatched from it). */
	pi.prompt = async (message, extra = {}) => {
		const r = await pi.request({ type: "prompt", message, ...extra });
		assert.equal(r.success, true, `prompt failed: ${r.error}`);
		return r;
	};
	pi.mark = () => pi.records.length;
	pi.settledAfter = (mark, ms = 90_000) => pi.until(() => pi.records.slice(mark).find((r) => r.type === "agent_settled"), ms, "agent_settled");
	pi.close = async () => {
		child.stdin.end();
		const t = setTimeout(() => child.kill("SIGTERM"), 15_000);
		const code = await exited;
		clearTimeout(t);
		return code;
	};
	return pi;
}

const ofType = (t) => (f) => f.t === t;
const lastNote = (pi) => pi.notes.at(-1) ?? "";
async function takeOwnerPrompts(pi) {
	await pi.prompt("/rc-probe take-owner-prompts");
	return JSON.parse(lastNote(pi));
}

async function main() {
	const agentDir = mkdtempSync(join(tmpdir(), "rc-e2e-"));
	mkdirSync(join(agentDir, "subroot"));
	// Small keepRecentTokens so a tiny session can still be compacted.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 50 } }));
	// A prompt template and a skill for the busy slash-prompt step.
	mkdirSync(join(agentDir, "prompts"));
	writeFileSync(join(agentDir, "prompts", "rc-template.md"), "---\ndescription: e2e template\n---\nTEMPLATE-MARKER: also reply with the word templated.\n");
	mkdirSync(join(agentDir, "skills", "rc-skill"), { recursive: true });
	writeFileSync(join(agentDir, "skills", "rc-skill", "SKILL.md"), "---\nname: rc-skill\ndescription: e2e skill. Never use it on your own.\n---\nSKILL-MARKER: also reply with the word skilled.\n");
	const cfgFile = join(agentDir, "remote-control.json");
	let hub = await startFakeHub({ codes: ["K7QF-3MXD"], features: ["presence", "user_files", "tool_files"] });
	// Every hub this run started (the restart step replaces it), for the request-header check.
	const hubs = [hub];
	const port = hub.port;
	console.log(`agent dir ${agentDir}, fake hub ${hub.url}, model ${MODEL}`);

	const pi = startPi({ agentDir, args: ["--rc"] });
	let token;
	let deviceId;
	let sessionId;
	let sessionFile;
	// A model other than MODEL that this machine has credentials for (from get_models).
	let otherModel;

	try {
		await step("pi starts in RPC mode; unpaired --rc does not connect", async () => {
			const st = await pi.request({ type: "get_state" });
			assert.equal(st.success, true);
			sessionId = st.data.sessionId;
			sessionFile = st.data.sessionFile;
			await sleep(500);
			assert.equal(hub.events.filter((e) => e.type === "socket-open").length, 0);
		});

		await step("/rc pair <url> <code> pairs, writes 0600 config, attaches", async () => {
			hub.mark();
			await pi.prompt(`/rc pair ${hub.url} k7qf 3mxd`);
			const pair = await hub.until(() => hub.http.find((h) => h.path === "/pair"), 10_000, "POST /pair");
			assert.equal(pair.body.code, "K7QF-3MXD");
			assert.ok(pair.body.name && pair.body.platform && pair.body.user !== undefined && pair.body.piVersion);
			const st = statSync(cfgFile);
			assert.equal(st.mode & 0o777, 0o600);
			const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
			assert.equal(cfg.version, 1);
			assert.equal(cfg.hubUrl, hub.url);
			assert.equal(cfg.hubName, "Test Hub");
			assert.match(cfg.deviceId, /^d_[0-9a-f]{12}$/);
			assert.equal(cfg.autoEnable, false);
			token = cfg.token;
			deviceId = cfg.deviceId;
		});

		await step("auth frame has every §6.2 field; ready → snapshot → state", async () => {
			const auth = await hub.waitFor(ofType("auth"));
			assert.equal(auth.v, 1);
			assert.equal(auth.deviceId, deviceId);
			assert.equal(auth.token, token);
			assert.equal(auth.session.id, sessionId);
			assert.equal(auth.session.cwd, REPO);
			assert.ok(auth.session.home);
			assert.ok("file" in auth.session);
			assert.ok(auth.session.piVersion);
			assert.equal(auth.session.mode, "rpc");
			for (const k of ["status", "title", "name", "model", "thinking", "context", "queued"]) assert.ok(k in auth.state, `state.${k}`);
			assert.equal(auth.state.status, "idle");
			assert.equal(auth.state.title, "New session");
			assert.equal(auth.state.model.id, MODEL.split("/")[1]);
			const snap = await hub.waitFor(ofType("snapshot"));
			assert.deepEqual(snap.items, []);
			assert.equal(snap.truncated, 0);
			const iSnap = hub.frames.indexOf(snap);
			const state = await hub.waitFor((f) => f.t === "state" && hub.frames.indexOf(f) > iSnap);
			assert.equal(state.status, "idle");
			await pi.until(() => pi.statuses.some((s) => s.key === "rc" && s.text === "rc ●"), 5000, "footer rc ●");
		});

		await step("viewers frame updates the footer (rc ● 1)", async () => {
			hub.setViewers(1);
			await pi.until(() => pi.statuses.some((s) => s.key === "rc" && s.text === "rc ● 1"), 5000, "footer rc ● 1");
		});

		await step("streamed turn: add user, add/delta/set assistant, working → idle with context", async () => {
			hub.mark();
			const m = pi.mark();
			await pi.prompt("Reply with the single word ok and nothing else.");
			await pi.settledAfter(m);
			const ops = await hub.until(() => {
				const s = hub.since();
				return s.some((f) => f.t === "state" && f.status === "idle") ? s : undefined;
			});
			const user = ops.find((f) => f.t === "add" && f.item.k === "user");
			assert.ok(user, "add user");
			assert.match(user.item.text, /single word ok/);
			assert.equal(user.item.images, 0);
			assert.ok(ops.find((f) => f.t === "state" && f.status === "working"), "state working");
			const add = ops.find((f) => f.t === "add" && f.item.k === "assistant");
			assert.ok(add, "add assistant");
			assert.equal(add.item.done, false);
			assert.match(add.item.id, /^l\d+$/);
			const streamed = ops.filter((f) => (f.t === "delta" || f.t === "set") && (f.id === add.item.id || f.item?.id === add.item.id));
			const final = streamed.at(-1);
			assert.equal(final.t, "set");
			assert.equal(final.item.done, true);
			assert.equal(final.item.stop, "stop");
			assert.ok(final.item.usage && typeof final.item.usage.input === "number" && "cost" in final.item.usage);
			assert.match(final.item.blocks.filter((b) => b.t === "text").map((b) => b.text).join(""), /ok/i);
			assert.ok(streamed.length >= 2, "streaming ops before the final set");
			const idle = ops.find((f) => f.t === "state" && f.status === "idle");
			assert.ok(idle.context && typeof idle.context.window === "number", "idle state carries context");
			assert.ok("queued" in idle);
			const title = ops.find((f) => f.t === "state" && typeof f.title === "string");
			assert.match(title.title, /single word ok/);
			if (VERBOSE) console.log(JSON.stringify(streamed).slice(0, 1500));
		});

		await step("tool turn: tool block pending → running → ok with output and ms", async () => {
			hub.mark();
			const m = pi.mark();
			await pi.prompt("Run the shell command `echo hi` with the bash tool, then reply with the single word done.");
			await pi.settledAfter(m);
			const ops = hub.since();
			// A streamed `set` of a tool block can come before its arguments are complete: take the last (final) one.
			const setWithTool = ops.findLast((f) => f.t === "set" && f.item.blocks?.some((b) => b.t === "tool" && typeof b.args?.command === "string"));
			assert.ok(setWithTool, "set with a tool block and its arguments");
			const block = setWithTool.item.blocks.find((b) => b.t === "tool");
			assert.equal(block.name, "bash");
			assert.match(block.args.command, /echo hi/);
			const running = ops.find((f) => f.t === "tool" && f.id === block.id && f.status === "running");
			const ok = ops.find((f) => f.t === "tool" && f.id === block.id && f.status === "ok");
			assert.ok(running && ok, "tool running and ok");
			assert.ok(ops.indexOf(running) < ops.indexOf(ok));
			assert.match(ok.out, /hi/);
			assert.equal(ok.outLen, ok.out.length);
			assert.equal(typeof ok.ms, "number");
		});

		await step("snapshot after reconnect shows tool results attached to tool blocks (entry ids)", async () => {
			hub.mark();
			hub.closeAll(1012, "restart");
			const snap = await hub.waitFor(ofType("snapshot"), 15_000);
			const kinds = snap.items.map((i) => i.k);
			assert.deepEqual([...new Set(kinds)].sort(), ["assistant", "user"]);
			assert.equal(kinds.filter((k) => k === "user").length, 2);
			const tool = snap.items.flatMap((i) => i.blocks ?? []).find((b) => b.t === "tool");
			assert.equal(tool.status, "ok");
			assert.match(tool.out, /hi/);
			assert.ok(!snap.items.some((i) => /^l\d+$/.test(i.id)), "snapshot uses entry ids");
			await hub.waitFor((f) => f.t === "state" && f.title);
		});

		await step("viewers 0: no deltas; boundary add/set still sent; 0 → 1 mid-stream sends a set of the partial", async () => {
			hub.setViewers(0);
			await pi.until(() => pi.statuses.at(-1)?.text === "rc ●", 5000, "footer rc ●");
			hub.mark();
			const m = pi.mark();
			await pi.prompt("Write the numbers from 1 to 150 separated by single spaces and nothing else.");
			const add = await hub.waitFor((f) => f.t === "add" && f.item.k === "assistant", 60_000);
			await pi.until(() => pi.records.slice(m).filter((r) => r.type === "message_update").length > 3, 60_000, "streaming started");
			const quiet = hub.since().filter((f) => (f.t === "delta" || f.t === "set") && (f.id ?? f.item?.id) === add.item.id);
			assert.deepEqual(quiet, [], "nothing streamed without viewers");
			hub.setViewers(1);
			const partial = await hub.waitFor((f) => f.t === "set" && f.item.id === add.item.id && f.item.done === false, 10_000);
			assert.ok(partial.item.blocks.some((b) => (b.t === "text" || b.t === "think") && b.text.length > 0), `partial set carries the text so far: ${JSON.stringify(partial.item).slice(0, 400)}`);
			await pi.settledAfter(m);
			const final = await hub.waitFor((f) => f.t === "set" && f.item.id === add.item.id && f.item.done === true);
			assert.match(final.item.blocks.map((b) => b.text ?? "").join(""), /\b150\b/);
			const iPartial = hub.frames.indexOf(partial);
			const iFinal = hub.frames.indexOf(final);
			const deltas = hub.frames.slice(iPartial, iFinal).filter((f) => f.t === "delta" && f.id === add.item.id);
			if (VERBOSE) console.log(`    deltas after the partial set: ${deltas.length}`);
		});

		await step("remote prompt with an image: user item counts it, no image data echoed", async () => {
			hub.mark();
			const m = pi.mark();
			const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
			const r = await hub.cmd({ t: "prompt", text: "This is a tiny test image. Reply with the single word seen.", images: [{ data: png, mimeType: "image/png" }] });
			assert.equal(r.ok, true, r.error);
			await pi.settledAfter(m);
			const user = hub.since().find((f) => f.t === "add" && f.item.k === "user");
			assert.equal(user.item.images, 1);
			assert.ok(!JSON.stringify(hub.since()).includes(png));
			assert.deepEqual(await takeOwnerPrompts(pi), [{ sessionId }], "only the hub prompt, not earlier local turns");
		});

		await step("user_files: the prompted PNG has a file card and file_read returns the stored bytes", async () => {
			const { item } = hub.since().find((f) => f.t === "add" && f.item.k === "user");
			const entry = readFileSync(sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)).find((e) => e.id === item.id);
			const bytes = Buffer.from(entry.message.content.find((b) => b.type === "image").data, "base64");
			const id = item.files[0].id;
			assert.match(id, /^m[0-9a-f]{32}$/);
			assert.deepEqual(item.files, [{ id, name: "image-1.png", type: "image/png", size: bytes.length, width: 1, height: 1 }]);
			const r = await hub.cmd({ t: "file_read", file: id, offset: 0, length: bytes.length });
			assert.equal(r.ok, true, r.error);
			assert.deepEqual(Buffer.from(r.data.b64, "base64"), bytes);
		});

		await step("tool_files: read a PNG, edit a text file, and open both from their live tool updates", async () => {
			const picture = join(agentDir, "tool-picture.png"), document = join(agentDir, "tool-document.txt");
			writeFileSync(picture, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
			writeFileSync(document, "before edit\n");
			hub.mark();
			const m = pi.mark();
			await pi.prompt(`Use the read tool on ${JSON.stringify(picture)} and the edit tool on ${JSON.stringify(document)} to replace 'before edit' with 'after edit'. Do both, then say done.`);
			await pi.settledAfter(m);
			const end = (name) => pi.records.slice(m).find(r => r.type === "tool_execution_end" && r.toolName === name && !r.isError);
			const read = end("read"), edit = end("edit");
			assert.ok(read && edit, "model used both built-in tools");
			const readOp = await hub.waitFor(f => f.t === "tool" && f.id === read.toolCallId && f.images);
			const editOp = await hub.waitFor(f => f.t === "tool" && f.id === edit.toolCallId && f.editDiff && f.file);
			const { images: [image] } = readOp, { file, editDiff } = editOp;
			assert.match(image.id, /^r[0-9a-f]{32}$/);
			assert.equal(image.name, "tool-picture.png");
			assert.equal(image.type, "image/png");
			assert.equal(readOp.file, undefined);
			assert.match(file.id, /^p[0-9a-f]{32}$/);
			assert.equal(file.kind, "path");
			assert.equal(file.name, "tool-document.txt");
			assert.match(editDiff.text, /-before edit\n\+after edit/);
			assert.equal(editDiff.cut, false);
			const saved = readFileSync(sessionFile, "utf8").trim().split("\n").map(line => JSON.parse(line))
				.find(e => e.message?.role === "toolResult" && e.message.toolCallId === read.toolCallId);
			const bytes = Buffer.from(saved.message.content.find(b => b.type === "image").data, "base64");
			assert.equal(image.size, bytes.length);
			const imageReply = await hub.cmd({ t: "file_read", file: image.id, offset: 0, length: image.size });
			assert.equal(imageReply.ok, true, imageReply.error);
			assert.deepEqual(Buffer.from(imageReply.data.b64, "base64"), bytes);
			const meta = await hub.cmd({ t: "file_stat", file: file.id });
			assert.equal(meta.ok, true, meta.error);
			assert.equal(meta.data.type, "text/plain");
			const textReply = await hub.cmd({ t: "file_read", file: file.id, offset: 0, length: meta.data.size, rev: meta.data.rev });
			assert.equal(textReply.ok, true, textReply.error);
			assert.equal(Buffer.from(textReply.data.b64, "base64").toString(), "after edit\n");
		});

		await step("RPC bash (!command) becomes a bash item", async () => {
			hub.mark();
			const r = await pi.request({ type: "bash", command: "echo rpcbash" });
			assert.equal(r.success, true);
			const add = await hub.waitFor((f) => f.t === "add" && f.item.k === "bash", 10_000);
			assert.equal(add.item.command, "echo rpcbash");
			assert.match(add.item.output, /rpcbash/);
			assert.equal(add.item.exit, 0);
			assert.equal(add.item.cancelled, false);
		});

		await step("remote prompt while idle starts a turn", async () => {
			hub.setViewers(1);
			hub.mark();
			const m = pi.mark();
			const reply = await hub.cmd({ t: "prompt", text: "Reply with the single word pong." });
			assert.deepEqual({ ok: reply.ok, data: reply.data }, { ok: true, data: {} });
			await pi.settledAfter(m);
			const user = hub.since().find((f) => f.t === "add" && f.item.k === "user");
			assert.match(user.item.text, /pong/);
		});

		await step("remote prompt while busy: steer and followUp are queued (deliverAs), no extension errors", async () => {
			hub.mark();
			const m = pi.mark();
			const errorsBefore = pi.errors.length;
			await pi.prompt("Run the shell command `sleep 4; echo slept` with the bash tool, then reply with the single word finished.");
			await hub.waitFor((f) => f.t === "tool" && f.status === "running", 60_000);
			const steer = await hub.cmd({ t: "prompt", text: "Also reply with the word steered.", mode: "steer" });
			const follow = await hub.cmd({ t: "prompt", text: "Then reply with the word followed.", mode: "followUp" });
			assert.equal(steer.ok, true, steer.error);
			assert.equal(follow.ok, true, follow.error);
			await hub.waitFor((f) => f.t === "state" && f.queued >= 1, 5000);
			await pi.until(() => {
				const s = pi.records.slice(m).filter((r) => r.type === "agent_settled");
				const users = hub.since().filter((f) => f.t === "add" && f.item.k === "user").map((f) => f.item.text);
				return s.length && users.some((t) => /steered/.test(t)) && users.some((t) => /followed/.test(t)) && pi.records.at(-1)?.type === "agent_settled";
			}, 120_000, "steer and followUp delivered");
			assert.equal(pi.errors.length, errorsBefore, JSON.stringify(pi.errors.slice(errorsBefore)));
			const idle = await hub.until(() => {
				const st = [...hub.since()].reverse().find((f) => f.t === "state" && f.status);
				return st?.status === "idle" ? st : undefined;
			}, 10_000, "hub-side idle state");
			assert.equal(idle.queued, 0);
		});

		// pi's docs say a command queued with deliverAs reaches the model as plain text; pi 1.7.0 dispatches
		// extension commands at once and expands skills and templates before queueing. This step pins which
		// sources run while busy (RUNS_WHILE_BUSY in lib/remote-control/slash.ts) and that the others are refused.
		await step("slash prompts while busy: extension command, prompt template and skill per RUNS_WHILE_BUSY; unknown /text is plain text", async () => {
			const cmds = (await hub.cmd({ t: "get_commands" })).data.commands;
			const sourceOf = (n) => cmds.find((c) => c.name === n)?.source;
			assert.deepEqual([sourceOf("rc-probe"), sourceOf("rc-template"), sourceOf("skill:rc-skill")], ["extension", "prompt", "skill"]);
			hub.mark();
			const m = pi.mark();
			const notesBefore = pi.notes.length;
			const errorsBefore = pi.errors.length;
			await pi.prompt("Run the shell command `sleep 4; echo slept` with the bash tool, then reply with the single word finished.");
			await hub.waitFor((f) => f.t === "tool" && f.status === "running", 60_000);
			const sent = {
				extSteer: await hub.cmd({ t: "prompt", text: "/rc-probe busy-steer", mode: "steer" }),
				extFollow: await hub.cmd({ t: "prompt", text: "/rc-probe busy-follow", mode: "followUp" }),
				template: await hub.cmd({ t: "prompt", text: "/rc-template", mode: "steer" }),
				skill: await hub.cmd({ t: "prompt", text: "/skill:rc-skill", mode: "followUp" }),
				unknown: await hub.cmd({ t: "prompt", text: "/rc-unknown-xyz ignore this line", mode: "steer" }),
			};
			const expectReply = (r, runs, name) =>
				runs ? assert.equal(r.ok, true, r.error) : assert.deepEqual({ ok: r.ok, error: r.error }, { ok: false, error: `/${name} can run once pi is idle` });
			expectReply(sent.extSteer, RUNS_WHILE_BUSY.extension, "rc-probe");
			expectReply(sent.extFollow, RUNS_WHILE_BUSY.extension, "rc-probe");
			expectReply(sent.template, RUNS_WHILE_BUSY.prompt, "rc-template");
			expectReply(sent.skill, RUNS_WHILE_BUSY.skill, "skill:rc-skill");
			assert.equal(sent.unknown.ok, true, sent.unknown.error);
			const users = () => hub.since().filter((f) => f.t === "add" && f.item.k === "user").map((f) => f.item.text);
			await pi.until(() => {
				const u = users();
				return (
					pi.records.at(-1)?.type === "agent_settled" &&
					pi.records.slice(m).some((r) => r.type === "agent_settled") &&
					u.some((t) => t.startsWith("/rc-unknown-xyz")) &&
					(!RUNS_WHILE_BUSY.prompt || u.some((t) => t.includes("TEMPLATE-MARKER"))) &&
					(!RUNS_WHILE_BUSY.skill || u.some((t) => t.includes("SKILL-MARKER")))
				);
			}, 120_000, "queued prompts delivered");
			const notes = pi.notes.slice(notesBefore);
			if (RUNS_WHILE_BUSY.extension) {
				assert.ok(notes.includes("rc-probe ran: busy-steer"), JSON.stringify(notes));
				assert.ok(notes.includes("rc-probe ran: busy-follow"), JSON.stringify(notes));
			} else {
				assert.ok(!notes.some((n) => n.startsWith("rc-probe ran")));
			}
			const u = users();
			assert.ok(!u.some((t) => t.startsWith("/rc-probe") || t.startsWith("/rc-template") || t.startsWith("/skill:")), `no literal command text reached the model: ${JSON.stringify(u)}`);
			if (RUNS_WHILE_BUSY.skill) assert.ok(u.some((t) => t.startsWith('<skill name="rc-skill"')), JSON.stringify(u));
			assert.ok(u.includes("/rc-unknown-xyz ignore this line"), "unknown /text is ordinary text");
			assert.equal(pi.errors.length, errorsBefore, JSON.stringify(pi.errors.slice(errorsBefore)));
		});

		await step("abort stops a running turn", async () => {
			hub.mark();
			const m = pi.mark();
			const r = await hub.cmd({ t: "prompt", text: "Run the shell command `sleep 30` with the bash tool." });
			assert.equal(r.ok, true);
			await hub.waitFor((f) => f.t === "tool" && f.status === "running", 60_000);
			const a = await hub.cmd({ t: "abort" });
			assert.deepEqual(a.data, {});
			await pi.settledAfter(m, 20_000);
			await hub.waitFor((f) => f.t === "state" && f.status === "idle", 10_000);
			await hub.waitFor((f) => f.t === "tool" && f.status === "error", 10_000);
		});

		await step("get_context returns the §8.6 breakdown", async () => {
			const r = await hub.cmd({ t: "get_context" });
			assert.equal(r.ok, true, r.error);
			const d = r.data;
			assert.equal(d.estimated, true);
			assert.equal(typeof d.window, "number");
			assert.equal(d.compactAt, d.window - 16384);
			assert.ok(d.categories.length > 0);
			const keys = d.categories.map((c) => c.key);
			for (const k of ["system", "tools", "user", "assistant", "toolResults"]) assert.ok(keys.includes(k), `category ${k}`);
			if (d.tokens !== null) assert.equal(d.categories.reduce((a, c) => a + c.tokens, 0), d.tokens);
			for (const c of d.categories) {
				assert.ok(c.tokens > 0);
				for (let i = 1; i < c.items.length; i++) assert.ok(c.items[i - 1].tokens >= c.items[i].tokens);
			}
			assert.ok(d.categories.find((c) => c.key === "tools").items.some((i) => i.label === "bash"));
			assert.ok(d.session.userMessages >= 4 && d.session.assistantMessages >= 4 && d.session.toolCalls >= 2);
			assert.equal(typeof d.session.cost, "number");
			if (VERBOSE) console.log(JSON.stringify(d).slice(0, 1500));
		});

		await step("get_models, get_commands, set_thinking, rename", async () => {
			const models = await hub.cmd({ t: "get_models" });
			assert.equal(models.ok, true);
			assert.ok(models.data.models.length > 0);
			assert.equal(models.data.models.filter((x) => x.current).length, 1);
			assert.deepEqual(models.data.thinkingLevels, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
			for (const k of ["provider", "id", "name", "reasoning", "contextWindow", "current"]) assert.ok(k in models.data.models[0]);
			const cmds = await hub.cmd({ t: "get_commands" });
			const names = cmds.data.commands.map((c) => c.name);
			assert.equal(new Set(names).size, names.length, `no name twice: ${names}`);
			const source = Object.fromEntries(cmds.data.commands.map((c) => [c.name, c.source]));
			for (const n of ["compact", "name", "model", "thinking", "tree", "fork", "clone", "new", "resume", "quit", "session", "copy"]) {
				assert.equal(source[n], "builtin", n);
			}
			for (const n of ["rc", "settings", "login", "logout", "reload", "exit", "share", "export", "hotkeys", "changelog", "scoped-models", "mcp", "trust", "import", "bug", "llama", "debug"]) {
				assert.equal(source[n], "terminal", n);
			}
			assert.equal(source["rc-probe"], "extension");
			for (const k of ["name", "description", "source"]) assert.ok(k in cmds.data.commands[0]);
			hub.mark();
			const th = await hub.cmd({ t: "set_thinking", level: "low" });
			assert.equal(th.ok, true, th.error);
			await hub.waitFor((f) => f.t === "state" && "thinking" in f);
			const bad = await hub.cmd({ t: "set_thinking", level: "bogus" });
			assert.equal(bad.ok, false);
			const rn = await hub.cmd({ t: "rename", name: "e2e session" });
			assert.equal(rn.ok, true);
			const st = await hub.waitFor((f) => f.t === "state" && f.name === "e2e session");
			assert.equal(st.title, "e2e session");
			hub.mark();
			const other = models.data.models.find((x) => !x.current && x.provider === "cliproxy" && /haiku/.test(x.id)) ?? models.data.models.find((x) => !x.current);
			otherModel = other;
			const sw = await hub.cmd({ t: "set_model", provider: other.provider, id: other.id });
			assert.equal(sw.ok, true, sw.error);
			const ms = await hub.waitFor((f) => f.t === "state" && f.model?.id === other.id);
			for (const k of ["provider", "id", "name", "contextWindow", "reasoning"]) assert.ok(k in ms.model, k);
			assert.ok("context" in ms, "model_select sends the context too (the window changes with the model)");
			const back = await hub.cmd({ t: "set_model", provider: MODEL.split("/")[0], id: MODEL.split("/").slice(1).join("/") });
			assert.equal(back.ok, true, back.error);
			const sm = await hub.cmd({ t: "set_model", provider: "nope", id: "nope" });
			assert.equal(sm.ok, false);
			const unknown = await hub.cmd({ t: "frobnicate" });
			assert.equal(unknown.ok, false);
		});

		await step("remote slash prompts: /name renames, the panel-only /model action does not dispatch as a prompt", async () => {
			await takeOwnerPrompts(pi); // Discard earlier accepted prompts.
			const n = await hub.cmd({ t: "prompt", text: "/name renamed by slash" });
			assert.equal(n.ok, true);
			await hub.waitFor((f) => f.t === "state" && f.name === "renamed by slash");
			const mdl = await hub.cmd({ t: "prompt", text: "/model" });
			assert.deepEqual({ ok: mdl.ok, error: mdl.error }, { ok: false, error: "/model only works in the terminal" });
			const empty = await hub.cmd({ t: "prompt", text: " " });
			assert.equal(empty.ok, false);
			assert.deepEqual(await takeOwnerPrompts(pi), []);
		});

		await step("/rc is terminal-only from the hub: status, pair and auto on do nothing", async () => {
			hub.mark();
			hub.codes.add("RCPA-JRXX");
			const notesBefore = pi.notes.length;
			const pairsBefore = hub.http.filter((h) => h.path === "/pair").length;
			const opensBefore = hub.events.filter((e) => e.type === "socket-open").length;
			const cfgBefore = readFileSync(cfgFile, "utf8");
			for (const text of ["/rc status", `/rc pair ${hub.url} RCPA-JRXX`, "/rc auto on", "/RC  auto   on", "  /rc off", "/rc\tunpair", "/rc"]) {
				const r = await hub.cmd({ t: "prompt", text });
				assert.deepEqual({ ok: r.ok, error: r.error }, { ok: false, error: "/rc only works in the terminal" }, text);
			}
			await sleep(1000);
			assert.deepEqual(pi.notes.slice(notesBefore), [], "no /rc output");
			assert.equal(hub.http.filter((h) => h.path === "/pair").length, pairsBefore, "no POST /pair");
			assert.equal(readFileSync(cfgFile, "utf8"), cfgBefore, "config unchanged (autoEnable still off)");
			assert.equal(hub.events.filter((e) => e.type === "socket-open").length, opensBefore, "no reconnect");
			assert.equal(hub.authed().length, 1, "still attached");
			assert.ok(!hub.since().some((f) => f.t === "bye"));
			assert.ok(!hub.since().some((f) => f.t === "add" && f.item.k === "user"), "nothing reached the model");
		});

		await step("compaction that fails after it started: reply at start, compacting, a Compaction failed note, back to idle", async () => {
			hub.mark();
			const r = await hub.cmd({ t: "compact", instructions: "rc-probe-fail" });
			assert.equal(r.ok, true, r.error);
			const iReply = hub.frames.findIndex((f) => f.t === "reply" && f.reqId === r.reqId);
			const compacting = hub.since().find((f) => f.t === "state" && f.status === "compacting");
			assert.ok(compacting && hub.frames.indexOf(compacting) < iReply, "compacting before the reply");
			const note = await hub.waitFor((f) => f.t === "add" && f.item.k === "note", 10_000);
			assert.deepEqual({ sub: note.item.sub, title: note.item.title, text: note.item.text }, { sub: "info", title: "Compaction failed", text: "probe compaction failure" });
			await hub.waitFor((f) => f.t === "state" && f.status === "idle" && hub.frames.indexOf(f) > hub.frames.indexOf(note), 5000);
			assert.ok(!hub.since().some(ofType("snapshot")));
		});

		await step("compact replies once compaction has started; a second compact and prompts are refused meanwhile; snapshot on success", async () => {
			hub.mark();
			const t0 = Date.now();
			const r = await hub.cmd({ t: "prompt", text: "/compact rc-probe-slow" });
			assert.equal(r.ok, true, r.error);
			assert.ok(Date.now() - t0 < 1500, "replied before the 2 s compaction finished");
			assert.ok(!hub.since().some(ofType("snapshot")), "reply came before the result");
			await hub.waitFor((f) => f.t === "state" && f.status === "compacting");
			const again = await hub.cmd({ t: "compact" });
			assert.deepEqual({ ok: again.ok, error: again.error }, { ok: false, error: "compaction already in progress" });
			const slash = await hub.cmd({ t: "prompt", text: "/compact" });
			assert.deepEqual({ ok: slash.ok, error: slash.error }, { ok: false, error: "compaction already in progress" });
			const p = await hub.cmd({ t: "prompt", text: "hello" });
			assert.deepEqual({ ok: p.ok, error: p.error }, { ok: false, error: "compaction in progress, try again when it finishes" });
			const snap = await hub.waitFor(ofType("snapshot"), 10_000);
			assert.ok(snap.items.some((i) => i.k === "note" && i.sub === "compaction" && i.title === "Context compacted" && i.text === "probe summary"));
			const st = await hub.waitFor((f) => f.t === "state" && hub.frames.indexOf(f) > hub.frames.indexOf(snap));
			assert.equal(st.status, "idle");
		});

		await step("remote /compact right after a compaction: error reply (failed before it started), no note", async () => {
			hub.mark();
			const r = await hub.cmd({ t: "prompt", text: "/compact" });
			assert.deepEqual({ ok: r.ok, error: r.error }, { ok: false, error: "Already compacted" });
			await sleep(300);
			assert.ok(!hub.since().some((f) => f.t === "add" && f.item.k === "note"));
			assert.ok(!hub.since().some((f) => f.t === "state" && f.status === "compacting"));
		});

		await step("/rc off sends bye off and closes", async () => {
			hub.mark();
			await pi.prompt("/rc off");
			await hub.waitFor((f) => f.t === "bye" && f.reason === "off");
			await hub.until(() => hub.authed().length === 0, 5000, "socket closed");
			await pi.until(() => pi.statuses.at(-1)?.key === "rc" && pi.statuses.at(-1)?.text === undefined, 5000, "footer cleared");
			await sleep(1500);
			assert.equal(hub.since().filter(ofType("auth")).length, 0, "no reconnect after /rc off");
			await assert.rejects(hub.cmd({ t: "prompt", text: "offline" }), /no agent connected/);
			await pi.prompt("/rc-probe self-message");
			await pi.until(() => pi.notes.includes("rc-probe ran: self-generated"));
			assert.deepEqual(await takeOwnerPrompts(pi), [], "no owner prompt from compact, refusals or a probe's own message");
		});

		await step("/rc (paired, detached) attaches; /rc (attached) shows the one-line status", async () => {
			hub.mark();
			await pi.prompt("/rc");
			await hub.waitFor(ofType("auth"));
			await hub.waitFor(ofType("snapshot"));
			await pi.until(() => pi.statuses.at(-1)?.text?.startsWith("rc ●"), 5000, "footer");
			await pi.prompt("/rc");
			await pi.until(() => /^rc: connected to Test Hub, \d+ viewers?$/.test(lastNote(pi)), 5000, "one-line status");
		});

		await step("ui_prompt_start/end (a confirm dialog) → state waiting {kind,title}, then back to idle", async () => {
			hub.mark();
			pi.answers.confirm = false;
			await pi.prompt("/rc unpair");
			const w = await hub.waitFor((f) => f.t === "state" && f.status === "waiting", 5000);
			assert.deepEqual(w.waiting, { kind: "confirm", title: "Unpair this device?" });
			await hub.waitFor((f) => f.t === "state" && f.status === "idle" && f.waiting === null, 5000);
			pi.answers.confirm = true;
			assert.ok(!hub.since().some((f) => f.t === "add" && f.item.title === "A dialog was cancelled"));
			assert.equal(JSON.parse(readFileSync(cfgFile, "utf8")).token, token, "cancelled unpair keeps the credentials");
		});

		await step("hub closes with 4401: no retry, rc ✗, /rc status says pair again", async () => {
			const opens = hub.events.filter((e) => e.type === "socket-open").length;
			hub.closeAll(4401, "unauthorized");
			await pi.until(() => pi.statuses.at(-1)?.text === "rc ✗", 5000, "footer rc ✗");
			await pi.until(() => pi.notes.some((n) => /pair again with \/rc pair/i.test(n)), 5000, "pair-again notification");
			await sleep(3000);
			assert.equal(hub.events.filter((e) => e.type === "socket-open").length, opens, "no reconnect after 4401");
			await pi.prompt("/rc status");
			await pi.until(() => /unauthorized: pair again/.test(lastNote(pi)), 5000, "status text");
		});

		await step("hub restart: reconnects with backoff and re-snapshots", async () => {
			hub.mark();
			await pi.prompt("/rc on");
			await hub.waitFor(ofType("snapshot"));
			const devices = hub.devices;
			await hub.stop();
			const down = Date.now();
			await pi.until(() => pi.statuses.at(-1)?.text === "rc ○", 5000, "footer rc ○");
			await sleep(2500);
			hub = await startFakeHub({ port, devices });
			hubs.push(hub);
			const auth = await hub.waitFor(ofType("auth"), 40_000);
			assert.ok(Date.now() - down > 2500);
			assert.equal(auth.session.id, sessionId);
			await hub.waitFor(ofType("snapshot"));
			await pi.until(() => pi.statuses.at(-1)?.text === "rc ●", 5000, "footer rc ● after reconnect");
		});

		await step("ping every 20 s is answered with pong; status shows connected, hub and device, never the token", async () => {
			hub.mark();
			await hub.waitFor(ofType("ping"), 25_000);
			await pi.prompt("/rc status");
			await pi.until(() => lastNote(pi).startsWith("Remote control: connected"), 5000, "status");
			const s = lastNote(pi);
			assert.match(s, /Hub: Test Hub \(http:\/\/127\.0\.0\.1:\d+\)/);
			assert.ok(s.includes(deviceId));
			assert.ok(!s.includes(token));
		});

		await step("new_session: old instance says bye shutdown, new instance attaches (--rc), one socket", async () => {
			hub.mark();
			const r = await pi.request({ type: "new_session" });
			assert.equal(r.success, true);
			await hub.waitFor((f) => f.t === "bye" && f.reason === "shutdown");
			const auth = await hub.waitFor(ofType("auth"));
			assert.notEqual(auth.session.id, sessionId);
			await sleep(2500);
			assert.equal(hub.authed().length, 1);
			assert.equal(hub.since().filter(ofType("auth")).length, 1, "old instance does not reconnect");
		});

		await step("process exit sends bye quit", async () => {
			hub.mark();
			const code = await pi.close();
			assert.equal(code, 0);
			await hub.waitFor((f) => f.t === "bye" && f.reason === "quit", 5000);
		});

		await step("the token never appears in pi output", async () => {
			assert.ok(!pi.raw.includes(token), "stdout");
			assert.ok(!pi.stderr.includes(token), "stderr");
			assert.equal(pi.errors.length, 0, JSON.stringify(pi.errors));
		});

		await step("attached RPC sends no seen, even to a hub advertising presence", () => {
			assert.deepEqual(hubs.flatMap((h) => h.seen()), []);
		});

		await step("real terminal: negotiated seen on local input only, immediate then at most once per 20 s", async () => {
			hub.features = ["presence"];
			const tui = spawn("python3", [join(REPO, "test/remote-control/tui-pty.py"), "pi", "--no-approve", "--tui-mode", "regular", "-e", REPO, "--rc", "--model", MODEL], {
				cwd: REPO, stdio: ["pipe", "ignore", "inherit"],
				env: { ...BASE_ENV, ...sandboxProcessEnv, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENTS_TEMP_ROOT: join(agentDir, "subroot") },
			});
			const exited = new Promise((resolve, reject) => { tui.once("exit", resolve); tui.once("error", reject); });
			const named = (name) => hub.waitFor((f) => f.t === "state" && f.name === name, 5000, `typed /name ${name}`);
			try {
				hub.mark();
				assert.equal((await hub.waitFor(ofType("auth"), 10_000, "PTY pi auth")).session.mode, "tui");
				await hub.waitFor(ofType("snapshot"));
				// The regular TUI delivers these bytes to the hook; none is a key or a paste.
				tui.stdin.write("\x1b[6;20;10t\x1b[I\x1b[O\x1b[<0;12;2M"); // Cell size, focus and SGR mouse press.
				const r = await hub.cmd({ t: "prompt", text: "Reply with the single word ok." });
				assert.equal(r.ok, true, r.error);
				await hub.waitFor((f) => f.t === "add" && f.item.k === "user", 10_000, "remote user prompt");
				await hub.waitFor((f) => f.t === "set" && f.item.k === "assistant" && f.item.done, 60_000, "remote reply");
				assert.deepEqual(hub.seen(), [], "neither terminal reports nor the remote turn indicate presence");

				tui.stdin.write("S"); // Do not submit: this must be observed before Enter.
				assert.deepEqual(await hub.waitFor(ofType("seen"), 2000), { t: "seen" });
				tui.stdin.write("ay o.\x1b[Dk\r"); // Left arrow inserts k before the period.
				await hub.waitFor((f) => f.t === "add" && f.item.text === "Say ok.", 5000, "unchanged typed prompt");
				await sleep(20_050);
				assert.deepEqual(hub.seen(), [{ t: "seen" }], "burst coalesced; no trailing signal while idle");

				const reconnect = async (features) => {
					hub.mark();
					hub.features = features;
					hub.closeAll(1012, "test feature renegotiation");
					await hub.waitFor(ofType("snapshot"));
				};
				await reconnect([]); // The cooldown has elapsed: it cannot mask stale feature negotiation.
				tui.stdin.write("/name old-hub\r");
				await named("old-hub");
				assert.deepEqual(hub.since().filter(ofType("seen")), [], "no presence on the older hub");
				await reconnect(["presence"]);
				tui.stdin.write("\x1b[200~/name pasted\x1b[201~");
				assert.deepEqual(await hub.waitFor(ofType("seen"), 2000), { t: "seen" });
				tui.stdin.write("\r");
				await named("pasted");
				tui.stdin.write("/rc off\r");
				await hub.waitFor((f) => f.t === "bye" && f.reason === "off");
				assert.deepEqual(hub.seen(), [{ t: "seen" }, { t: "seen" }]);
			} finally {
				tui.stdin.end(); // The PTY helper stops and reaps its pi before exiting.
				await exited;
				hub.features = [];
			}
		});

		// ---- runs that must never connect ----
		const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
		writeFileSync(cfgFile, JSON.stringify({ ...cfg, autoEnable: true }), { mode: 0o600 });
		const printRun = async (env, args = [], message = "Reply with the single word ok.", { checkExit = true } = {}) => {
			const before = hub.events.filter((e) => e.type === "socket-open").length;
			const child = spawn("pi", ["-e", REPO, "-p", "--model", MODEL, ...args, message], {
				env: { ...BASE_ENV, ...sandboxProcessEnv, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENTS_TEMP_ROOT: join(agentDir, "subroot"), ...env },
				stdio: ["ignore", "pipe", "pipe"],
				cwd: REPO,
			});
			let out = "";
			child.stdout.on("data", (c) => (out += c));
			child.stderr.on("data", (c) => (out += c));
			const code = await new Promise((r) => child.on("exit", r));
			await sleep(500);
			if (checkExit) assert.equal(code, 0, out);
			assert.equal(hub.events.filter((e) => e.type === "socket-open").length, before, "print mode connected to the hub");
		};
		await step("pi -p with autoEnable true does not connect", () => printRun({}));
		await step("pi -p with PI_RC=1 and --rc does not connect", () => printRun({ PI_RC: "1" }, ["--rc"]));
		await step("pi -p '/rc on' and pi -p '/rc' (paired) do not attach: only tui and rpc sessions can", async () => {
			// Print mode shows no notifications and exits before a socket would open, so the evidence is the
			// session: an attach appends an rc {enabled:true} entry. A copy keeps the e2e session as it is.
			// (Outside the agent dir: pi moves a --session file found there into its sessions folder.)
			const copyDir = mkdtempSync(join(tmpdir(), "rc-e2e-print-"));
			const copy = join(copyDir, "session.jsonl");
			copyFileSync(sessionFile, copy);
			const rcEntries = () => readFileSync(copy, "utf8").split("\n").filter((l) => l.includes('"customType":"rc"')).map((l) => JSON.parse(l).data.enabled);
			// The resumed session's last reply is the one the abort step cut off, which pi -p reports with exit 1.
			const run = (message) => printRun({ PI_RC: "0" }, ["--session", copy], message, { checkExit: false });
			await run("/rc off");
			assert.deepEqual(rcEntries().slice(-1), [false], "commands do run in print mode (/rc off recorded)");
			const n = rcEntries().length;
			await run("/rc on");
			await run("/rc");
			assert.equal(rcEntries().length, n, "neither /rc on nor /rc attached in print mode");
			rmSync(copyDir, { recursive: true, force: true });
		});

		await step("PI_RC=0 wins over --rc, autoEnable and the session's rc entry", async () => {
			const before = hub.events.filter((e) => e.type === "socket-open").length;
			const p = startPi({ agentDir, args: ["--rc", "--session", sessionFile], env: { PI_RC: "0" } });
			const st = await p.request({ type: "get_state" });
			assert.equal(st.data.sessionId, sessionId, "resumed the e2e session (it has rc entries)");
			await sleep(1500);
			await p.close();
			assert.equal(hub.events.filter((e) => e.type === "socket-open").length, before);
		});

		await step("PI_SUBAGENT_CHILD=1 (RPC child resuming a session with rc {enabled:true}) never connects", async () => {
			const before = hub.events.filter((e) => e.type === "socket-open").length;
			const entries = readFileSync(sessionFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
			const rc = entries.filter((e) => e.type === "custom" && e.customType === "rc");
			assert.equal(rc.at(-1)?.data?.enabled, true, "the session's latest rc entry is enabled");
			const p = startPi({ agentDir, args: ["--rc", "--session", sessionFile], env: { PI_SUBAGENT_CHILD: "1", PI_RC: "1" } });
			const st = await p.request({ type: "get_state" });
			assert.equal(st.data.sessionId, sessionId);
			await p.prompt("/rc-probe file-tools");
			assert.equal(JSON.parse(lastNote(p)).registered, false, "no send_file in a subagent child");
			await sleep(1500);
			await p.prompt("/rc status");
			await p.until(() => lastNote(p).startsWith("Remote control: detached"), 5000, "status says detached");
			assert.equal(await p.close(), 0);
			assert.equal(hub.events.filter((e) => e.type === "socket-open").length, before, "a subagent child connected to the hub");
		});

		await step("resume without PI_RC re-attaches from the session's rc entry; RPC without daemon IPC keeps native waiting only", async () => {
			hub.mark();
			const p = startPi({ agentDir, args: ["--session", sessionFile], env: { PI_RC_HOSTED: "1" }, answers: { confirm: false } });
			const st = await p.request({ type: "get_state" });
			assert.equal(st.data.sessionId, sessionId);
			const auth = await hub.waitFor(ofType("auth"), 10_000);
			assert.equal(auth.session.id, sessionId);
			const snap = await hub.waitFor(ofType("snapshot"));
			assert.ok(snap.items.length > 0);
			hub.mark();
			const mark = p.mark();
			await p.prompt("/rc unpair");
			await hub.waitFor((f) => f.t === "state" && f.status === "waiting");
			await hub.waitFor((f) => f.t === "state" && f.waiting === null && f.status === "idle");
			assert.ok(!auth.session.caps.includes("dialogs"));
			assert.ok(!hub.since().some(f => f.dialog || (f.t === "add" && f.item.title === "A dialog was cancelled")));
			assert.ok(!p.records.slice(mark).some((r) => r.type === "agent_start"));
			assert.ok(!readFileSync(sessionFile, "utf8").includes("A dialog was cancelled"));
			await p.close();
			await hub.waitFor((f) => f.t === "bye" && f.reason === "quit", 5000);
		});

		await step("/rc unpair: confirm, POST /unpair, credentials deleted, detached", async () => {
			hub.mark();
			const p = startPi({ agentDir, args: ["--session", sessionFile] });
			await hub.waitFor(ofType("snapshot"), 10_000);
			hub.mark();
			await p.prompt("/rc unpair");
			await hub.until(() => hub.http.find((h) => h.path === "/unpair" && h.body.deviceId === deviceId), 5000, "POST /unpair");
			await hub.waitFor((f) => f.t === "bye" && f.reason === "off", 5000);
			const after = JSON.parse(readFileSync(cfgFile, "utf8"));
			assert.equal(after.token, undefined);
			assert.equal(after.deviceId, undefined);
			assert.equal(after.hubUrl, hub.url);
			assert.equal(statSync(cfgFile).mode & 0o777, 0o600);
			await p.until(() => /device unpaired/.test(lastNote(p)), 5000, "unpair note");
			await p.prompt("/rc on");
			await p.until(() => /not paired/.test(lastNote(p)), 5000, "not paired note");
			await p.prompt("/rc settings");
			await p.until(() => lastNote(p).startsWith("Remote control: not paired"), 5000, "settings fallback text");
			await p.prompt("/rc auto off");
			await p.until(() => /enable on new sessions is off/.test(lastNote(p)), 5000, "auto off");
			assert.equal(JSON.parse(readFileSync(cfgFile, "utf8")).autoEnable, false);
			await p.prompt("/rc bogus");
			await p.until(() => /Unknown subcommand/.test(lastNote(p)), 5000, "usage");
			assert.equal(p.errors.length, 0, JSON.stringify(p.errors));
			assert.equal(await p.close(), 0);
		});

		await step("/rc while unpaired asks for a code (ctx.ui.input) and pairs against the stored hub URL", async () => {
			hub.codes.add("TESTK7QF");
			const p = startPi({ agentDir, answers: { input: ["test-k7qf"] } });
			await p.request({ type: "get_state" });
			hub.mark();
			await p.prompt("/rc");
			await hub.waitFor(ofType("snapshot"), 10_000);
			assert.ok(JSON.parse(readFileSync(cfgFile, "utf8")).token);
			await p.close();
			assert.ok(!p.raw.includes(JSON.parse(readFileSync(cfgFile, "utf8")).token));
		});

		await step("set_model in a session with scoped models (--models) refuses models outside them", async () => {
			hub.mark();
			const p = startPi({ agentDir, args: ["--rc", "--models", MODEL] });
			await p.request({ type: "get_state" });
			await hub.waitFor(ofType("snapshot"), 10_000);
			const models = await hub.cmd({ t: "get_models" });
			assert.deepEqual(models.data.models.map((x) => `${x.provider}/${x.id}`), [MODEL]);
			const r = await hub.cmd({ t: "set_model", provider: otherModel.provider, id: otherModel.id });
			assert.deepEqual({ ok: r.ok, error: r.error }, { ok: false, error: `${otherModel.provider}/${otherModel.id} is not one of this session's scoped models` });
			const [provider, ...id] = MODEL.split("/");
			const same = await hub.cmd({ t: "set_model", provider, id: id.join("/") });
			assert.equal(same.ok, true, same.error);
			assert.equal(p.errors.length, 0, JSON.stringify(p.errors));
			assert.equal(await p.close(), 0);
		});

		await step("no request to the hub carried an Origin header; every POST was application/json (hub rules 403/415)", async () => {
			const reqs = hubs.flatMap((h) => h.requests);
			const upgrades = reqs.filter((r) => r.kind === "upgrade");
			const posts = reqs.filter((r) => r.method === "POST");
			assert.ok(upgrades.length >= 5, `upgrades ${upgrades.length}`);
			assert.deepEqual([...new Set(posts.map((r) => r.path))].sort(), ["/pair", "/unpair"]);
			for (const r of reqs) assert.equal(r.headers.origin, undefined, `${r.kind} ${r.path} sent Origin ${r.headers.origin}`);
			for (const r of posts) assert.equal(r.headers["content-type"], "application/json", r.path);
		});

		await step("a hub that does not list the subagents feature gets no subs op and sub_* commands are refused", async () => {
			assert.deepEqual(hubs.flatMap((h) => h.subs()), []);
			const p = startPi({ agentDir, args: ["--rc"] });
			await p.request({ type: "get_state" });
			hub.mark();
			await hub.waitFor(ofType("snapshot"), 10_000);
			const r = await hub.cmd({ t: "sub_stop", run: "x" });
			assert.deepEqual({ ok: r.ok, error: r.error }, { ok: false, error: "Subagents are not available in this session" });
			await sleep(2500);
			assert.deepEqual(hub.subs(), []);
			assert.equal(await p.close(), 0);
		});
	} finally {
		await stopHeldPis();
		await hub.stop();
		rmSync(agentDir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------------------------------------
// Subagents (DESIGN.md §11) with real pi-subagents. SAFETY: every pi started here runs with its own
// PI_SUBAGENTS_TEMP_ROOT and PI_CODING_AGENT_DIR, so it can never see or control a run outside this sandbox.
// pi-subagents and this package are loaded as settings packages, so its children (separate pi processes with
// the same agent dir) get the cliproxy provider too; pi-subagents loads after the remote-control extension.
// ---------------------------------------------------------------------------------------------------------
const PI_SUBAGENTS = process.env.PI_SUBAGENTS_PACKAGE ?? join(homedir(), ".pi", "agent", "npm", "node_modules", "pi-subagents");

async function subagentsMain() {
	assert.ok(existsSync(join(PI_SUBAGENTS, "package.json")), `pi-subagents not found at ${PI_SUBAGENTS} (set PI_SUBAGENTS_PACKAGE)`);
	const sandbox = mkdtempSync(join(tmpdir(), "rc-e2e-subagents-"));
	const tempRoot = join(sandbox, "runs");
	const agentDir = join(sandbox, "agent");
	const plainDir = join(sandbox, "without-subagents");
	const noPidfd = sandboxSignalUnavailable();
	let hub;
	try {
		for (const dir of [agentDir, plainDir, tempRoot]) mkdirSync(dir);
		const deviceId = "d_5e5e5e5e5e5e";
		const token = "e2e-subagents-token";
		hub = await startFakeHub({ features: ["subagents"], devices: new Map([[deviceId, { token, name: "e2e" }]]) });
		const cfg = { version: 1, hubUrl: hub.url, hubName: "Test Hub", deviceId, deviceName: "e2e", token, pairedAt: Date.now(), autoEnable: false };
		for (const [dir, packages] of [
			[agentDir, [REPO, PI_SUBAGENTS]],
			[plainDir, [REPO]],
		]) {
			writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages }));
			writeFileSync(join(dir, "remote-control.json"), JSON.stringify(cfg), { mode: 0o600 });
		}
		const env = { PI_SUBAGENTS_TEMP_ROOT: tempRoot };
		console.log(`subagents: agent dir ${agentDir}, PI_SUBAGENTS_TEMP_ROOT ${tempRoot}, pi-subagents ${PI_SUBAGENTS}`);
		let pi = startPi({ agentDir, args: ["--rc"], env, extensions: [PROBE] });
		/** The hub's current value (the newest `subs` op). */
		const current = () => hub.subs().at(-1)?.subs;
		const brief = () => JSON.stringify(current()?.runs?.map((r) => [r.label, r.state, r.steps.map((x) => `${x.status}:${x.tool?.name ?? "-"}`)]));
		const runWhere = (pred, ms = 90_000, label = "run") =>
			hub.until(() => hub.subs().map((f) => f.subs?.runs.find(pred)).find(Boolean), ms, label).catch((err) => {
				throw new Error(`${err.message}; runs: ${brief()}`);
			});
		const byLabel = (label, pred = () => true) => (r) => r.label === label && pred(r);
		// pi-subagents wakes the parent for completions; a prompt waits until it is idle again.
		const idle = async () => {
			for (let quiet = 0; quiet < 3; ) {
				const st = await pi.request({ type: "get_state" });
				quiet = st.data.isStreaming || st.data.isCompacting ? 0 : quiet + 1;
				await sleep(300);
			}
		};
		const launch = async (text) => {
			await idle();
			const m = pi.mark();
			await pi.prompt(text);
			await pi.settledAfter(m, 120_000);
		};
		const bg = (label, task) =>
			`Use the subagent tool exactly once to launch agent "delegate" in the background (async: true) with label "${label}" and task: "${task}" Then reply with the single word launched.`;
		const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
		const checkIds = () => {
			for (const op of hub.subs()) {
				if (!op.subs) continue;
				for (const r of op.subs.runs) {
					assert.match(r.id, ID);
					if (r.parent !== null) assert.match(r.parent, ID);
				}
				for (const q of op.subs.requests) {
					assert.match(q.id, ID);
					assert.match(q.run, ID);
				}
			}
		};
		let sleeper;
		let sessionFile;
		await step("subagents: a hub with the feature gets subs {runs:[],requests:[]} right after attaching", async () => {
			const st = await pi.request({ type: "get_state" });
			sessionFile = st.data.sessionFile;
			await hub.waitFor(ofType("snapshot"), 15_000);
			hub.setViewers(1);
			const op = await hub.waitFor(ofType("subs"), 10_000);
			assert.deepEqual(op.subs, { runs: [], requests: [] });
		});

		// Any step that starts a detached runner must be able to clean it up if the step throws.
		if (noPidfd) {
			results.push({ name: "subagent runner scenarios", ok: true, skipped: true });
			console.log(`  - SKIP subagent runner scenarios: ${noPidfd}`);
			return;
		}

		await step("subagents: a background single run appears running, then completed, with sane fields; its tool block links the run", async () => {
			hub.mark();
			await launch(bg("sleeper", "Run the shell command `sleep 6` with bash, then reply with the single word done."));
			// A step can be reported running a moment before its child's session file exists (the next frame has it),
			// so wait for the first running frame that also has the transcript.
			const running = await runWhere(byLabel("sleeper", (r) => r.state === "running" && r.steps[0]?.status === "running" && r.steps[0].transcript), 60_000, "sleeper running with a transcript");
			sleeper = running.id;
			assert.match(running.id, ID);
			assert.deepEqual(
				{ mode: running.mode, fg: running.fg, parent: running.parent, cwd: running.cwd, endedAt: running.endedAt },
				{ mode: "single", fg: false, parent: null, cwd: REPO, endedAt: null },
				JSON.stringify(running),
			);
			assert.deepEqual(running.can, ["steer", "pause", "stop"]);
			assert.equal(typeof running.startedAt, "number");
			assert.equal(typeof running.deadlineAt, "number");
			assert.equal(running.steps.length, 1);
			const s = running.steps[0];
			assert.deepEqual({ i: s.i, agent: s.agent, label: s.label, status: s.status, transcript: s.transcript, nested: s.nested }, { i: 0, agent: "delegate", label: "sleeper", status: "running", transcript: true, nested: 0 });
			assert.equal(s.model, MODEL.split("/")[1]);
			const link = hub.since().find((f) => f.t === "tool" && f.run === sleeper);
			assert.ok(link, "a tool op carries run for the subagent tool block");
			const withTool = await runWhere((r) => r.id === sleeper && r.steps[0].tool?.name === "bash", 30_000, "bash open in sleeper");
			assert.match(withTool.steps[0].tool.args, /sleep 6/);
			const done = await runWhere((r) => r.id === sleeper && r.state === "complete", 90_000, "sleeper complete");
			assert.equal(typeof done.endedAt, "number");
			assert.ok(done.endedAt >= done.startedAt);
			assert.deepEqual(done.can, ["resume"]);
			assert.deepEqual({ status: done.steps[0].status, tool: done.steps[0].tool, attention: done.steps[0].attention }, { status: "complete", tool: null, attention: null });
			assert.ok(done.steps[0].turns >= 1 && done.steps[0].tools >= 1 && done.steps[0].tokens.total > 0, JSON.stringify(done.steps[0]));
			// At most one subs op per second per connection (a little slack for timer jitter).
			const ops = hub.subs().map((f) => hub.received.get(f));
			assert.ok(ops.length >= 3);
			for (let k = 1; k < ops.length; k++) if (ops[k].peer === ops[k - 1].peer) assert.ok(ops[k].at - ops[k - 1].at >= 950, `subs ${ops[k].at - ops[k - 1].at} ms apart`);
		});

		let cursor;
		await step("subagents: sub_get returns the child transcript as items; a cursor call returns only what is new", async () => {
			const r = await hub.cmd({ t: "sub_get", run: sleeper, i: 0, cursor: null });
			assert.equal(r.ok, true, r.error);
			const { items, reset, truncated } = r.data;
			cursor = r.data.cursor;
			assert.deepEqual({ reset, truncated }, { reset: false, truncated: 0 });
			assert.equal(typeof cursor, "string");
			assert.ok(items.some((i) => i.k === "user" && /sleep 6/.test(i.text)), JSON.stringify(items).slice(0, 500));
			const tool = items.flatMap((i) => i.blocks ?? []).find((b) => b.t === "tool" && b.name === "bash");
			assert.equal(tool.status, "ok");
			assert.ok(items.some((i) => i.k === "assistant" && i.done && i.blocks.some((b) => b.t === "text" && /done/i.test(b.text))));
			const again = await hub.cmd({ t: "sub_get", run: sleeper, i: 0, cursor });
			assert.deepEqual(again.data, { items: [], cursor, reset: false, truncated: 0 }, "nothing new since the cursor");
			const stale = await hub.cmd({ t: "sub_get", run: sleeper, i: 0, cursor: "zz.1" });
			assert.equal(stale.data.reset, true);
			assert.equal(stale.data.items.length, items.length);
		});

		let steerable;
		await step("subagents: sub_steer is delivered to a running child; sub_get with the old cursor then returns only new items", async () => {
			await idle();
			await pi.prompt(bg("steerable", "Run the shell command `sleep 8` with bash, then reply with one short sentence."));
			const run = await runWhere(byLabel("steerable", (r) => r.state === "running" && r.steps[0].tool?.name === "bash"), 60_000, "steerable in bash");
			steerable = run.id;
			const first = await hub.cmd({ t: "sub_get", run: steerable, i: 0, cursor: null });
			assert.equal(first.ok, true, first.error);
			const seen = new Set(first.data.items.map((i) => i.id));
			const r = await hub.cmd({ t: "sub_steer", run: steerable, i: 0, text: "Include the word STEERED in your final reply.", mode: "steer" });
			assert.equal(r.ok, true, r.error);
			// A steer that arrives while the child's bash tool is open is queued by pi-subagents until the tool ends.
			assert.ok([JSON.stringify({ delivered: true }), JSON.stringify({ delivered: false, note: "queued" })].includes(JSON.stringify(r.data)), JSON.stringify(r.data));
			await runWhere((x) => x.id === steerable && x.state === "complete", 90_000, "steerable complete");
			const next = await hub.cmd({ t: "sub_get", run: steerable, i: 0, cursor: first.data.cursor });
			assert.equal(next.data.reset, false);
			const ids = next.data.items.map((i) => i.id);
			assert.ok(ids.length > 0);
			assert.ok(!next.data.items.some((i) => i.k === "user" && /sleep 8/.test(i.text)), "the first user item is not sent again");
			assert.ok(next.data.items.some((i) => i.k === "user" && /STEERED/.test(i.text)), `steer reached the child: ${JSON.stringify(next.data.items).slice(0, 800)}`);
			for (const it of next.data.items) if (seen.has(it.id)) assert.equal(it.k, "assistant", "only changed items come again (the tool block got its result)");
		});

		let pauser;
		await step("subagents: sub_pause makes the run paused; sub_resume starts a new run from its session and reports it", async () => {
			await launch(bg("pauser", "Run the shell command `sleep 60` with bash, then reply with the single word done."));
			const run = await runWhere(byLabel("pauser", (r) => r.state === "running" && r.steps[0].tool?.name === "bash"), 60_000, "pauser in bash");
			pauser = run.id;
			const p = await hub.cmd({ t: "sub_pause", run: pauser });
			assert.deepEqual({ ok: p.ok, error: p.error, data: p.data }, { ok: true, error: undefined, data: {} });
			const paused = await runWhere((r) => r.id === pauser && r.state === "paused", 60_000, "pauser paused");
			assert.ok(paused.can.includes("resume"), JSON.stringify(paused.can));
			const r = await hub.cmd({ t: "sub_resume", run: pauser, i: 0, text: "Do not run any tool. Reply with the single word resumed." });
			assert.equal(r.ok, true, r.error);
			assert.match(r.data.run, ID);
			assert.notEqual(r.data.run, pauser);
			const resumed = await runWhere((x) => x.id === r.data.run, 30_000, "resumed run listed");
			assert.equal(resumed.fg, false);
			await runWhere((x) => x.id === r.data.run && x.state === "complete", 90_000, "resumed run complete");
		});

		await step("subagents: sub_stop ends a running run (stopped, nothing more accepted)", async () => {
			await launch(bg("stopper", "Run the shell command `sleep 60` with bash, then reply with the single word done."));
			const run = await runWhere(byLabel("stopper", (r) => r.state === "running" && r.steps[0].tool?.name === "bash"), 60_000, "stopper in bash");
			const r = await hub.cmd({ t: "sub_stop", run: run.id });
			assert.deepEqual({ ok: r.ok, data: r.data }, { ok: true, data: {} }, r.error);
			const stopped = await runWhere((x) => x.id === run.id && x.state === "stopped", 60_000, "stopper stopped");
			assert.deepEqual(stopped.can, []);
			const again = await hub.cmd({ t: "sub_stop", run: run.id });
			assert.deepEqual({ ok: again.ok, error: again.error }, { ok: false, error: "This run cannot be stopped now" });
		});

		// When the parent pi spawned the runner, pi-subagents sees it exit and repairs the run to `failed` within a
		// second, before the agent's own pid check can call it `lost`; `lost` (a stale `running` status.json with a
		// dead pid) is covered by subagents.test.ts with a recorded killed-runner status. This step pins that a dead
		// runner never stays `running` and takes no more commands.
		await step("subagents: a run whose runner process dies does not stay running (lost or repaired to failed) and takes no commands", async () => {
			await launch(bg("victim", "Run the shell command `sleep 60` with bash, then reply with the single word done."));
			const run = await runWhere(byLabel("victim", (r) => r.state === "running" && r.steps[0].tool?.name === "bash"), 60_000, "victim in bash");
			// Only a runner of this sandbox, found through its own run folder.
			const st = JSON.parse(readFileSync(join(tempRoot, "async-subagent-runs", run.id, "status.json"), "utf8"));
			assert.equal(st.runId, run.id);
			assert.ok(signalSandboxRunner(st.pid, tempRoot, "SIGKILL").includes(st.pid), "killed the verified sandbox runner");
			const dead = await runWhere((r) => r.id === run.id && (r.state === "lost" || r.state === "failed"), 15_000, "victim lost or failed");
			assert.ok(!dead.can.includes("steer") && !dead.can.includes("pause"), JSON.stringify(dead.can));
			const bad = await hub.cmd({ t: "sub_steer", run: run.id, i: 0, text: "x" });
			assert.deepEqual({ ok: bad.ok, error: bad.error }, { ok: false, error: "This run cannot be steered now" });
		});

		await step("subagents: a foreground run is reported while it runs (fg:true, can []), sub_get refuses the display-only row, and it is gone when the call returns", async () => {
			await idle();
			const m = pi.mark();
			await pi.prompt(
				'Use the subagent tool exactly once, in the foreground (async: false), agent "delegate", label "fgrun", task: "Run the shell command `sleep 6` with bash, then reply with the single word done." Then reply with the word finished.',
			);
			const fg = await runWhere(byLabel("fgrun", (r) => r.fg && r.steps[0]?.tool?.name === "bash"), 90_000, "foreground run in bash");
			assert.deepEqual({ state: fg.state, can: fg.can, mode: fg.mode, agent: fg.steps[0].agent }, { state: "running", can: [], mode: "single", agent: "delegate" });
			const stop = await hub.cmd({ t: "sub_stop", run: fg.id });
			assert.deepEqual({ ok: stop.ok, error: stop.error }, { ok: false, error: "Unknown run" });
			assert.equal(fg.steps[0].transcript, false);
			const g = await hub.cmd({ t: "sub_get", run: fg.id, i: 0, cursor: null });
			assert.deepEqual({ ok: g.ok, error: g.error }, { ok: false, error: "Unknown run" });
			await pi.settledAfter(m, 120_000);
			await hub.until(() => !current().runs.some((r) => r.id === fg.id), 10_000, "foreground run gone");
		});

		await step("subagents: a workflow is one run (mode workflow, steps []) and each child its own run with parent and key", async () => {
			await launch(
				'Call the subagent tool exactly once with these arguments and nothing else: {"workflow": "parallel", "async": true, "args": {"tasks": [{"agent": "delegate", "label": "wf-one", "task": "Run the shell command `sleep 4` with bash, then reply with the word one."}, {"agent": "delegate", "label": "wf-two", "task": "Reply with the word two."}]}}. Then reply with the single word launched.',
			);
			const root = await runWhere((r) => r.mode === "workflow", 60_000, "workflow root");
			assert.deepEqual({ steps: root.steps, label: root.label, fg: root.fg }, { steps: [], label: "parallel", fg: false });
			const kids = await hub.until(() => {
				return hub.subs().map((f) => f.subs?.runs.filter((r) => r.parent === root.id && r.key)).find((ks) => ks?.length === 2);
			}, 60_000, "two workflow children");
			assert.deepEqual(kids.map((k) => k.key).sort(), ["task-1", "task-2"]);
			assert.deepEqual(kids.map((k) => k.label).sort(), ["wf-one", "wf-two"]);
			const done = await runWhere((r) => r.id === root.id && r.state === "complete", 90_000, "workflow complete");
			assert.deepEqual(done.can, []);
			const order = current().runs.map((r) => r.id);
			for (const k of kids) assert.ok(order.includes(k.id));
		});

		await step("subagents: a child's contact_supervisor is a pending request; sub_answer makes the parent reply and it turns answered", async () => {
			hub.mark();
			await launch(
				"Important rule for this session: when a subagent sends you a supervisor request, do NOT answer it and do not call subagent_supervisor unless a user message gives you the answer; just reply with the single word waiting. Now " +
					bg("asker", "Call the contact_supervisor tool with reason need_decision and message: Pick A or B? Then reply with exactly the answer you received."),
			);
			const req = await hub.until(() => current()?.requests?.find((q) => q.state === "pending"), 90_000, "pending request");
			assert.equal(req.reason, "need_decision");
			assert.match(req.body, /Pick A or B\?/);
			assert.equal(req.agent, "delegate");
			assert.equal(req.i, 0);
			assert.equal(req.reply, null);
			const asker = current().runs.find((r) => r.id === req.run);
			assert.equal(asker?.label, "asker");
			await runWhere((r) => r.id === req.run && r.steps[0].attention === "supervisor", 20_000, "supervisor attention");
			const note = await hub.waitFor((f) => (f.t === "add" || f.t === "snapshot") && (f.item ?? {}).sub === "agent", 20_000);
			assert.deepEqual({ title: note.item.title, run: note.item.run }, { title: "delegate needs a decision", run: req.run });
			// Let the parent's own reaction to the request settle first.
			await idle();
			assert.equal(current().requests.find((q) => q.id === req.id).state, "pending", "the parent did not answer on its own");
			assert.deepEqual(await takeOwnerPrompts(pi), [], "subagent activity did not announce an owner prompt");
			const { data: { sessionId } } = await pi.request({ type: "get_state" });
			const r = await hub.cmd({ t: "sub_answer", req: req.id, text: "B" });
			assert.deepEqual({ ok: r.ok, data: r.data }, { ok: true, data: {} }, r.error);
			const answered = await hub.until(() => current()?.requests?.find((q) => q.id === req.id && q.state === "answered"), 90_000, "answered");
			assert.equal(answered.reply, "B");
			await runWhere((x) => x.id === req.run && x.state === "complete", 90_000, "asker complete");
			const again = await hub.cmd({ t: "sub_answer", req: req.id, text: "A" });
			assert.deepEqual({ ok: again.ok, error: again.error }, { ok: false, error: "This request is answered" });
			await idle();
			assert.deepEqual(await takeOwnerPrompts(pi), [{ sessionId }], "only the accepted sub_answer");
		});

		await step("subagents: unknown run and request ids are refused; ids in every subs op match the hub's pattern", async () => {
			for (const cmd of [
				{ t: "sub_stop", run: "no-such-run" },
				{ t: "sub_get", run: "../../etc", i: 0, cursor: null },
				{ t: "sub_steer", run: 42, i: 0, text: "x" },
			]) {
				const r = await hub.cmd(cmd);
				assert.deepEqual({ ok: r.ok, error: r.error }, { ok: false, error: "Unknown run" }, JSON.stringify(cmd));
			}
			const q = await hub.cmd({ t: "sub_answer", req: "nope", text: "x" });
			assert.deepEqual({ ok: q.ok, error: q.error }, { ok: false, error: "Unknown request" });
			checkIds();
		});

		await step("subagents: /rc status has an Agents line", async () => {
			await pi.prompt("/rc status");
			await pi.until(() => /^Agents: \d+ running/m.test(lastNote(pi)), 5000, "Agents line");
		});

		await step("subagents: nothing is sent while detached; right after /rc on the value lists the runs again", async () => {
			await pi.prompt("/rc off");
			await hub.until(() => hub.authed().length === 0, 5000, "detached");
			const before = hub.subs().length;
			await sleep(2000);
			assert.equal(hub.subs().length, before);
			hub.mark();
			await pi.prompt("/rc on");
			const op = await hub.waitFor(ofType("subs"), 15_000);
			const ids = op.subs.runs.map((r) => r.id);
			for (const id of [sleeper, steerable, pauser]) assert.ok(ids.includes(id), `${id} listed after attach: ${ids}`);
		});

		await step("subagents: a new pi process resuming the session lists its finished runs (from pi-subagents' records)", async () => {
			assert.equal(await pi.close(), 0);
			hub.mark();
			pi = startPi({ agentDir, args: ["--session", sessionFile], env, extensions: [] });
			const op = await hub.until(() => hub.since().filter(ofType("subs")).find((f) => f.subs?.runs?.length), 20_000, "subs with runs");
			const ids = op.subs.runs.map((r) => r.id);
			for (const id of [sleeper, steerable, pauser]) assert.ok(ids.includes(id), `${id} listed after restart: ${ids}`);
			assert.ok(op.subs.requests.some((q) => q.state === "answered" && q.reply === "B"));
			assert.equal(pi.errors.length, 0, JSON.stringify(pi.errors));
			assert.equal(await pi.close(), 0);
		});

		await step("subagents: a session switch (new_session) reports the new session's own, empty value", async () => {
			hub.mark();
			pi = startPi({ agentDir, args: ["--rc", "--session", sessionFile], env, extensions: [] });
			await hub.until(() => hub.since().filter(ofType("subs")).find((f) => f.subs?.runs?.length), 20_000, "old session's runs");
			hub.mark();
			const r = await pi.request({ type: "new_session" });
			assert.equal(r.success, true);
			const auth = await hub.waitFor(ofType("auth"), 15_000);
			const op = await hub.waitFor((f) => f.t === "subs" && hub.frames.indexOf(f) > hub.frames.indexOf(auth), 15_000);
			assert.deepEqual(op.subs, { runs: [], requests: [] });
			assert.equal(await pi.close(), 0);
		});

		await step("subagents: a pi without pi-subagents sends subs: null once and refuses the commands", async () => {
			hub.mark();
			const p = startPi({ agentDir: plainDir, args: ["--rc"], env, extensions: [] });
			await p.request({ type: "get_state" });
			const op = await hub.waitFor(ofType("subs"), 15_000);
			assert.equal(op.subs, null);
			for (const cmd of [{ t: "sub_get", run: sleeper, i: 0, cursor: null }, { t: "sub_answer", req: "x", text: "y" }]) {
				const r = await hub.cmd(cmd);
				assert.deepEqual({ ok: r.ok, error: r.error }, { ok: false, error: "Subagents are not available in this session" });
			}
			await sleep(2500);
			assert.equal(hub.since().filter(ofType("subs")).length, 1);
			assert.equal(await p.close(), 0);
		});
	} finally {
		await stopHeldPis();
		try { await hub?.stop(); } finally {
			try { if (!noPidfd) await stopSandboxRunners(tempRoot); } finally { rmSync(sandbox, { recursive: true, force: true }); }
		}
	}
}

// Real shell_job tool calls through the shells suite's local scripted provider, including its reload command.
async function shellsMain() {
	const box = shellSandbox();
	let hub;
	try {
		const settings = join(box.agent, "settings.json");
		writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, "utf8")), extensions: [join(REPO, "extensions/remote-control.ts")] }));
		hub = await startFakeHub({ codes: ["K7QF-3MXD"] });
		hub.setViewers(1);
		const pi = shellRpc(box);
		const shellCmd = async (cmd) => {
			const reply = await hub.cmd(cmd);
			if (VERBOSE) console.log("    hub>", JSON.stringify({ t: "cmd", reqId: reply.reqId, cmd }), "\n    pi>", JSON.stringify(reply));
			return reply;
		};
		let job, cursor;
		await step("shells: ready replaces the list; a real shell_job start is reported", async () => {
			await pi.prompt(`/rc pair ${hub.url} k7qf 3mxd`);
			assert.deepEqual((await hub.waitFor(ofType("shells"))).shells, { jobs: [] });
			job = (await pi.call({ action: "start", command: shellCommands.cursor, wake: "none", name: "cursor job" })).id;
			const f = await hub.waitFor((f) => f.t === "shells" && f.shells.jobs.some((j) => j.id === job && j.lastLine === "first"));
			const [j] = f.shells.jobs;
			assert.equal(j.state, "running");
			assert.equal(j.command, shellCommands.cursor);
			assert.ok(!("pid" in j));
			if (VERBOSE) console.log("    pi>", JSON.stringify(f));
		});
		await step("shells: read a tail, then just new output from the cursor", async () => {
			const first = await shellCmd({ t: "shell_get", job, cursor: null });
			assert.equal(first.ok, true, first.error);
			cursor = first.data.cursor;
			assert.deepEqual(first.data, { state: "running", exit: null, text: "first\n", cursor: 6, dropped: false });
			box.gate("advance");
			await hub.waitFor((f) => f.t === "shells" && f.shells.jobs.some((j) => j.id === job && j.lastLine === "second"));
			const next = await shellCmd({ t: "shell_get", job, cursor });
			assert.equal(next.ok, true, next.error);
			assert.deepEqual(next.data, { state: "running", exit: null, text: "second\n", cursor: 13, dropped: false });
		});
		await step("shells: reload reports the same running job on the new connection", async () => {
			hub.mark();
			await pi.prompt("/probe-reload");
			const auth = await hub.waitFor(ofType("auth"));
			const f = await hub.waitFor((f) => f.t === "shells" && hub.received.get(f).peer === hub.received.get(auth).peer && f.shells.jobs.length);
			assert.deepEqual(f.shells.jobs.map((j) => [j.id, j.state, j.lastLine]), [[job, "running", "second"]]);
			assert.equal((await shellCmd({ t: "shell_get", job, cursor })).data.text, "second\n");
		});
		await step("shells: wrong job refused; stop returns killed and publishes the final list", async () => {
			for (const t of ["shell_get", "shell_stop"]) {
				const r = await shellCmd({ t, job: "s123456" });
				assert.equal(r.ok, false);
				assert.match(r.error, /Unknown shell/);
			}
			hub.mark();
			const r = await shellCmd({ t: "shell_stop", job });
			assert.equal(r.ok, true, r.error);
			assert.deepEqual(r.data, { state: "killed" });
			await hub.waitFor((f) => f.t === "shells" && f.shells.jobs.some((j) => j.id === job && j.state === "killed"));
			assert.ok(!pi.records.some((r) => r.type === "message_end" && r.message?.customType === "shell-event"));
		});
		await step("shells: renegotiate on reattach; an old hub receives no list and cannot read or stop", async () => {
			const reattach = async (features) => {
				await pi.prompt("/rc off");
				hub.features = features;
				hub.mark();
				await pi.prompt("/rc on");
				await hub.waitFor(ofType("snapshot"));
			};
			await reattach([]);
			for (const t of ["shell_get", "shell_stop"]) {
				const reply = await shellCmd({ t, job });
				assert.equal(reply.ok, false);
				assert.match(reply.error, /not available/);
			}
			assert.ok(!hub.since().some(ofType("shells")));
			await reattach(["shells"]);
			assert.deepEqual((await hub.waitFor(ofType("shells"))).shells.jobs.map((j) => [j.id, j.state]), [[job, "killed"]]);
		});
		await step("shells_fg: a model bash call is reported after 2 s with its block id, handed over by shell_background, then exits", async () => {
			await pi.prompt("/rc off");
			hub.features = ["shells", "shells_fg"];
			hub.mark();
			await pi.prompt("/rc on");
			await hub.waitFor(ofType("snapshot"));
			const m = pi.mark();
			await pi.prompt(`bash ${JSON.stringify({ command: shellForeground.sleep })}`);
			const start = await pi.wait(() => pi.records.slice(m).find((r) => r.type === "tool_execution_start" && r.toolName === "bash"), "bash running");
			const call = start.toolCallId;
			const attached = await hub.waitFor((f) => f.t === "shells" && f.shells.jobs.some((j) => j.fg), 6000, "fg job");
			const fg = attached.shells.jobs.find((j) => j.fg);
			if (VERBOSE) console.log("    pi>", JSON.stringify(attached));
			assert.deepEqual({ ...fg, id: "", startedAt: 0 }, {
				id: "", name: "sleep", command: shellForeground.sleep, state: "running", exit: null, wake: "none",
				startedAt: 0, endedAt: null, lastLine: "", fg: true, call,
			});
			assert.ok(hub.received.get(attached).at - fg.startedAt >= 2000, "reported only after 2 s");
			assert.ok(hub.since().some((f) => f.t === "tool" && f.id === call && f.status === "running"), "call is the tool block id");
			const reply = await shellCmd({ t: "shell_background", job: fg.id });
			assert.equal(reply.ok, true, reply.error);
			assert.deepEqual(reply.data, { state: "running" });
			const handOver = new RegExp(`^Command was moved to the background by the user after \\d+s and is still running as shell job ${fg.id}\\. `);
			const end = await pi.wait(() => pi.records.slice(m).find((r) => r.type === "tool_execution_end" && r.toolName === "bash"), "bash returned");
			assert.equal(end.isError, false);
			assert.match(end.result.content[0].text, handOver);
			const block = await hub.waitFor((f) => f.t === "tool" && f.id === call && f.status === "ok", 6000, "tool block end");
			assert.match(block.out, handOver);
			const listed = await hub.waitFor((f) => f.t === "shells" && f.shells.jobs.some((j) => j.id === fg.id && !("fg" in j)), 6000, "adopted job");
			const { fg: _attached, ...adopted } = { ...fg, wake: "exit" };
			assert.deepEqual(listed.shells.jobs.find((j) => j.id === fg.id), adopted, "no fg, same call");
			const again = await shellCmd({ t: "shell_background", job: fg.id });
			assert.equal(again.error, "This command is no longer in the foreground.");
			await pi.settled(m);
			const w = pi.mark();
			const exited = await hub.waitFor((f) => f.t === "shells" && f.shells.jobs.some((j) => j.id === fg.id && j.state === "exited"), 40_000, "adopted job exits");
			const ended = exited.shells.jobs.find((j) => j.id === fg.id);
			assert.deepEqual(ended, { ...adopted, state: "exited", exit: 0, endedAt: ended.endedAt, lastLine: "done" });
			assert.ok(ended.endedAt - ended.startedAt >= 30_000);
			await pi.settled(w, 12000);
		});
		await pi.close();
	} finally {
		try { await box.cleanup(); } finally { await hub?.stop(); }
	}
}

async function filesMain() {
	const agentDir = mkdtempSync(join(tmpdir(), "rc-files-e2e-"));
	let pi, hub, file, initial, snapshotBlock;
	const bytes = Buffer.from("Pi Remote file\n"), path = join(agentDir, "report.txt");
	const tools = async (op = "file-tools") => {
		await pi.prompt(`/rc-probe ${op}`);
		return JSON.parse(lastNote(pi));
	};
	const callFile = async (path, caption) => {
		hub.mark();
		const mark = pi.mark();
		await pi.prompt(`Use the send_file tool exactly once now with ${JSON.stringify({ path, ...(caption && { caption }) })}. Do not inspect the path or use any other tool. Even if the call fails, just say done.`);
		await pi.settledAfter(mark);
		const end = pi.records.slice(mark).find(r => r.type === "tool_execution_end" && r.toolName === "send_file");
		assert.ok(end, "model called send_file");
		return end;
	};
	const read = async (offset, length) => {
		const cmd = { t: "file_read", file: file.id, offset, length };
		const reply = await hub.cmd(cmd);
		assert.equal(reply.ok, true, reply.error);
		assert.deepEqual(reply.data, { b64: bytes.subarray(offset, offset + length).toString("base64") });
		if (offset === 0 && length === 3) console.log("    file exchange:", JSON.stringify({ t: "cmd", reqId: reply.reqId, cmd }), JSON.stringify(reply));
		return Buffer.from(reply.data.b64, "base64");
	};
	const checkSnapshot = async () => {
		const snap = await hub.waitFor(ofType("snapshot"), 15000);
		snapshotBlock = snap.items.flatMap(i => i.blocks ?? []).find(b => b.file?.id === file.id);
		assert.equal(snapshotBlock?.name, "send_file");
		assert.deepEqual(snapshotBlock.file, file);
		await read(0, bytes.length);
	};
	try {
		writeFileSync(path, bytes);
		hub = await startFakeHub({ codes: ["K7QF-3MXD", "TEST-K7QF"] });
		pi = startPi({ agentDir, args: ["--rc"] });
		await step("files: fresh unpaired RPC has no send_file; first pair registers just that tool", async () => {
			initial = await tools("disable-read");
			assert.equal(initial.registered, false);
			assert.ok(!initial.active.includes("read"));
			await pi.prompt(`/rc pair ${hub.url} k7qf-3mxd`);
			await hub.waitFor(ofType("snapshot"));
			assert.deepEqual(await tools(), { active: [...initial.active, "send_file"].sort(), registered: true });
		});
		await step("files: live send_file has metadata and no bytes; private copy is in the throwaway agent dir", async () => {
			const end = await callFile(path, "Sample report");
			const op = await hub.waitFor(f => f.t === "tool" && f.id === end.toolCallId && f.status === "ok");
			file = op.file;
			assert.match(file.id, /^f[0-9a-f]{32}$/);
			assert.deepEqual(file, { id: file.id, name: "report.txt", type: "text/plain", caption: "Sample report", size: bytes.length });
			assert.deepEqual(end.result, { content: [{ type: "text", text: "Sent report.txt (15 B) to the user." }], details: { file } });
			assert.deepEqual(readFileSync(join(agentDir, "remote-control-files", file.id)), bytes);
		});
		await step("files: two concurrent reads return exact chunks; deleting the source does not change them; wrong id refused", async () => {
			assert.deepEqual(Buffer.concat(await Promise.all([read(0, 3), read(3, bytes.length - 3)])), bytes);
			rmSync(path);
			await read(0, bytes.length);
			const r = await hub.cmd({ t: "file_read", file: `f${"0".repeat(32)}`, offset: 0, length: 1 });
			assert.equal(r.ok, false);
			assert.equal(r.error, "bad_request");
		});
		await step("files: reconnect snapshots and serves the sent file", async () => {
			hub.mark(); hub.closeAll(1012, "restart");
			await checkSnapshot();
			console.log("    file block:", JSON.stringify(snapshotBlock));
		});
		await step("files: reloaded extension rebuilds the same snapshot and read authority", async () => {
			hub.mark();
			await pi.prompt("/rc-probe reload");
			await checkSnapshot();
		});
		await step("files: detached send queues a card; an old hub gets no file and cannot read; reattach renegotiates", async () => {
			await pi.prompt("/rc off");
			writeFileSync(path, bytes);
			const end = await callFile(path);
			assert.match(end.result.content[0].text, /the user will see it when this session is attached to Pi Remote/);
			file = end.result.details.file;
			hub.features = []; hub.mark();
			await pi.prompt("/rc on");
			const snap = await hub.waitFor(ofType("snapshot"));
			assert.ok(!snap.items.flatMap(i => i.blocks ?? []).some(b => "file" in b));
			assert.equal((await hub.cmd({ t: "file_read", file: file.id, offset: 0, length: 1 })).error, "bad_request");
			const oldHub = await callFile(path);
			assert.match(oldHub.result.content[0].text, /^Saved .*the user will see it when/);
			assert.ok(!hub.since().find(f => f.t === "tool" && f.file));
			hub.features = ["files"]; hub.mark(); hub.closeAll(1012, "restart");
			await checkSnapshot();
		});
		await step("files: sending a directory returns a plain error and no card", async () => {
			const end = await callFile(agentDir);
			assert.equal(end.isError, true);
			const op = await hub.waitFor(f => f.t === "tool" && f.id === end.toolCallId && f.status === "error");
			assert.match(op.out, /not a regular file/i);
			assert.ok(!("file" in op));
		});
		await step("files: unpair deactivates only send_file; execution rechecks pairing; pairing again restores just send_file", async () => {
			const before = (await tools("disable-read")).active;
			await pi.prompt("/rc unpair");
			assert.deepEqual((await tools()).active, before.filter(n => n !== "send_file"));
			await tools("toggle-send-file"); // Simulate another extension activating the still-registered tool.
			const end = await callFile(path);
			assert.equal(end.isError, true);
			assert.match(end.result.content[0].text, /not paired/);
			await tools("toggle-send-file");
			await pi.prompt(`/rc pair ${hub.url} test-k7qf`);
			assert.deepEqual((await tools()).active, before);
		});
		assert.deepEqual(pi.errors, []);
	} finally {
		try { await pi?.close(); } finally { await hub?.stop(); rmSync(agentDir, { recursive: true, force: true }); }
	}
}

// Going back and branching (DESIGN.md §16) on a real RPC pi: four small model turns.
async function rewindMain() {
	const agentDir = mkdtempSync(join(tmpdir(), "rc-rewind-e2e-"));
	const oldForkDir = mkdtempSync(join(tmpdir(), "rc-rewind-old-fork-"));
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const entriesOf = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
	const entryOf = (file, id) => entriesOf(file).find((e) => e.id === id);
	/** The system message entry pi wrote right before user message `id`, or undefined (only ids are ever printed). */
	const systemParent = (id) => {
		const p = entryOf(sessionFile, entryOf(sessionFile, id)?.parentId);
		return p?.type === "message" && p.message?.role === "system" ? { id: p.id, parentId: p.parentId } : undefined;
	};
	const userAdd = (f) => f.t === "add" && f.item.k === "user";
	const users = (snap) => snap.items.filter((i) => i.k === "user").map((i) => i.text);
	const refusal = async (cmd) => {
		const r = await hub.cmd(cmd);
		return { ok: r.ok, error: r.error };
	};
	const busy = { ok: false, error: "pi is working. Stop it first." };
	let pi, hub, sessionFile, oldSessionId, u1, u2, u3, forked;
	const TWO = "This is a tiny test image. Reply with the single word two.";
	try {
		hub = await startFakeHub({ codes: ["K7QF-3MXD"], features: ["rewind"] });
		pi = startPi({ agentDir, args: ["--rc"] });

		await step("rewind: RPC auth carries the supported capabilities and no parent; a live user add carries its entry id, before the assistant's add", async () => {
			await pi.request({ type: "get_state" });
			// As in real sessions, pi writes a system entry before each later prompt: the prompt changes every run.
			await pi.prompt("/rc-probe prompt-runs");
			await pi.prompt(`/rc pair ${hub.url} k7qf-3mxd`);
			const auth = await hub.waitFor(ofType("auth"));
			assert.deepEqual(auth.session.caps, ["rewind", "attachment_upload", "attachment_receipts", "model_defaults"]);
			assert.ok(!("parent" in auth.session));
			await hub.waitFor(ofType("snapshot"));
			hub.mark();
			const m = pi.mark();
			assert.equal((await hub.cmd({ t: "prompt", text: "Reply with the single word one." })).ok, true);
			await pi.settledAfter(m);
			const st = (await pi.request({ type: "get_state" })).data;
			sessionFile = st.sessionFile;
			oldSessionId = st.sessionId;
			u1 = (await hub.waitFor(userAdd)).item;
			assert.equal(entryOf(sessionFile, u1.id)?.message?.role, "user", `live user id ${u1.id} is its entry id`);
			assert.ok(!("alt" in u1));
			const frames = hub.since();
			const iAssistant = frames.findIndex((f) => f.t === "add" && f.item.k === "assistant");
			assert.ok(iAssistant > frames.findIndex(userAdd), "user add first");
		});

		await step("rewind: replies with the message's text and image, then a snapshot of the shorter branch; the file is unchanged", async () => {
			hub.mark();
			const m = pi.mark();
			assert.equal((await hub.cmd({ t: "prompt", text: TWO, images: [{ data: png, mimeType: "image/png" }] })).ok, true);
			await pi.settledAfter(m);
			u2 = (await hub.waitFor(userAdd)).item;
			const entry = entryOf(sessionFile, u2.id);
			assert.ok(entry, "entry id");
			const before = readFileSync(sessionFile, "utf8");
			hub.mark();
			const r = await hub.cmd({ t: "rewind", entryId: u2.id });
			assert.equal(r.ok, true, r.error);
			const image = entry.message.content.find((b) => b.type === "image");
			assert.deepEqual(r.data, { text: TWO, images: [{ data: image.data, mimeType: image.mimeType }], imagesOmitted: 0 });
			const snap = await hub.waitFor(ofType("snapshot"));
			assert.ok(hub.frames.indexOf(snap) > hub.frames.findIndex((f) => f.t === "reply" && f.reqId === r.reqId), "the snapshot follows the reply");
			assert.deepEqual(snap.items.map((i) => i.k), ["user", "assistant"]);
			assert.equal(snap.items[0].id, u1.id);
			assert.equal(readFileSync(sessionFile, "utf8"), before);
		});

		await step("rewind: all four refused while a turn runs; that prompt is a second version (alt on its live add and in the next snapshot)", async () => {
			hub.mark();
			const m = pi.mark();
			const r = await hub.cmd({ t: "prompt", text: "Run the shell command `sleep 4` with the bash tool, then reply with the single word three." });
			assert.equal(r.ok, true, r.error);
			await hub.waitFor((f) => f.t === "tool" && f.status === "running", 60_000);
			for (const t of ["rewind", "fork", "versions"]) assert.deepEqual(await refusal({ t, entryId: u1.id }), busy, t);
			assert.deepEqual(await refusal({ t: "navigate", entryId: u2.id }), busy, "navigate");
			await pi.settledAfter(m);
			u3 = (await hub.waitFor(userAdd)).item;
			// Not siblings: pi wrote a system entry before each, and the one before u3 hangs under u2's (the rewind's
			// leaf), so they share only their anchor, u1's reply.
			const s2 = systemParent(u2.id);
			const s3 = systemParent(u3.id);
			assert.ok(s2 && s3, "a system entry right before u2 and before u3");
			assert.notEqual(s3.id, s2.id);
			assert.equal(s3.parentId, s2.id, "u3's system entry follows the rewind's leaf");
			const a1 = entryOf(sessionFile, s2.parentId);
			assert.equal(a1?.message?.role, "assistant", "u2's system entry follows u1's reply");
			assert.equal(a1.parentId, u1.id);
			assert.equal(u3.alt, 1);
			hub.mark();
			hub.closeAll(1012, "restart");
			const snap = await hub.waitFor(ofType("snapshot"), 15_000);
			assert.deepEqual(snap.items.filter((i) => i.k === "user").map((i) => [i.id, i.alt]), [[u1.id, undefined], [u3.id, 1]]);
		});

		await step("versions lists both; navigate shows the other one as it ended; already shown, local, unknown and off-branch ids are refused", async () => {
			const v = await hub.cmd({ t: "versions", entryId: u3.id });
			assert.equal(v.ok, true, v.error);
			assert.deepEqual(v.data.versions.map((x) => [x.entryId, x.current, x.text]), [[u2.id, false, TWO], [u3.id, true, u3.text]]);
			assert.equal(v.data.versions[0].messages, 1);
			assert.ok(v.data.versions[1].messages >= 2, "the tool call and the reply (the tool result is not counted)");
			for (const x of v.data.versions) assert.equal(typeof x.ts, "number");
			assert.deepEqual(await refusal({ t: "rewind", entryId: u2.id }), { ok: false, error: "This message is no longer part of the conversation." });
			hub.mark();
			const nav = await hub.cmd({ t: "navigate", entryId: u2.id });
			assert.deepEqual({ ok: nav.ok, data: nav.data }, { ok: true, data: {} });
			const snap = await hub.waitFor(ofType("snapshot"));
			assert.ok(hub.frames.indexOf(snap) > hub.frames.findIndex((f) => f.t === "reply" && f.reqId === nav.reqId));
			assert.deepEqual(snap.items.map((i) => [i.k, i.id ?? null]).slice(0, 3), [["user", u1.id], ["assistant", snap.items[1].id], ["user", u2.id]]);
			assert.equal(snap.items[2].alt, 1);
			assert.equal(snap.items.at(-1).k, "assistant");
			assert.deepEqual(await refusal({ t: "navigate", entryId: u2.id }), { ok: false, error: "This version is already shown." });
			assert.deepEqual(await refusal({ t: "rewind", entryId: "l99" }), { ok: false, error: "This message cannot be used yet. Try again in a moment." });
			assert.deepEqual(await refusal({ t: "fork", entryId: "0000beef" }), { ok: false, error: "This message is no longer part of the conversation." });
			assert.deepEqual(await refusal({ t: "versions", entryId: "bad id" }), { ok: false, error: "bad_request" });
		});

		const still = { ok: false, error: "pi is still working on the last request." };
		await step("one operation at a time: a second navigate and a panel prompt meanwhile are refused; the first finishes with its snapshot", async () => {
			await pi.prompt("/rc-probe slow-tree 1500");
			hub.mark();
			const first = hub.cmd({ t: "navigate", entryId: u3.id });
			await sleep(300);
			assert.deepEqual(await refusal({ t: "navigate", entryId: u3.id }), still);
			assert.deepEqual(await refusal({ t: "rewind", entryId: u1.id }), still);
			assert.deepEqual(await refusal({ t: "prompt", text: "Reply with the single word no." }), still);
			const r = await first;
			assert.equal(r.ok, true, r.error);
			const snap = await hub.waitFor(ofType("snapshot"));
			assert.equal(snap.items.filter((i) => i.k === "user")[1].id, u3.id);
			assert.ok(!hub.since().some(userAdd), "the prompt never ran");
		});

		await step("a timeout answers, but a retry is refused until pi's call has settled; then its snapshot follows (P1-2)", async () => {
			await pi.prompt("/rc-probe slow-tree 27000");
			hub.mark();
			const t0 = Date.now();
			assert.deepEqual(await refusal({ t: "navigate", entryId: u2.id }), { ok: false, error: "pi did not answer in time. Try again." });
			assert.ok(Date.now() - t0 >= 24_000);
			assert.deepEqual(await refusal({ t: "navigate", entryId: u2.id }), still, "the first may still land");
			const snap = await hub.waitFor((f) => f.t === "snapshot" && f.items.some((i) => i.id === u2.id), 10_000);
			assert.ok(snap, "it landed; the hub is told");
			await pi.prompt("/rc-probe slow-tree 0");
			assert.deepEqual(await refusal({ t: "navigate", entryId: u2.id }), { ok: false, error: "This version is already shown." }, "the slot is free again");
		});

		await step("the hidden /rc-tree is not in get_commands, refused as a remote prompt, and does nothing with a wrong token", async () => {
			const cmds = await hub.cmd({ t: "get_commands" });
			assert.ok(!cmds.data.commands.some((c) => c.name.startsWith("rc-tree")));
			assert.deepEqual(await refusal({ t: "prompt", text: `/rc-tree x rewind 1 ${u1.id}` }), { ok: false, error: "/rc-tree cannot be sent from the panel" });
			hub.mark();
			const m = pi.mark();
			await pi.prompt(`/rc-tree ${"0".repeat(48)} rewind 1 ${u1.id}`);
			// Under a name pi does not know it is not a command; it must still never become a prompt.
			await pi.prompt(`/rc-tree:7 ${"0".repeat(48)} rewind 1 ${u1.id}`);
			await sleep(800);
			assert.ok(!hub.since().some((f) => f.t === "snapshot" || userAdd(f)), "no navigation, nothing sent to the model");
			assert.ok(!pi.records.slice(m).some((r) => r.type === "agent_start"));
			assert.deepEqual(pi.errors, []);
		});

		await step("fork: the old session answers with the new id, text and image, then says bye; the new one attaches with parent and the shorter branch", async () => {
			await pi.prompt("/rc-probe slow-tree 1500");
			hub.mark();
			const pending = hub.cmd({ t: "fork", entryId: u2.id });
			await sleep(400);
			// A terminal (here RPC) fork while the panel's is in pi's before-fork step is cancelled (P0-2).
			assert.deepEqual((await pi.request({ type: "fork", entryId: u1.id })).data, { cancelled: true });
			const r = await pending;
			assert.equal(r.ok, true, r.error);
			forked = r.data;
			const image = entryOf(sessionFile, u2.id).message.content.find((b) => b.type === "image");
			assert.deepEqual({ ...forked, sessionId: undefined }, { text: TWO, images: [{ data: image.data, mimeType: image.mimeType }], imagesOmitted: 0, sessionId: undefined });
			assert.notEqual(forked.sessionId, oldSessionId);
			const bye = await hub.waitFor((f) => f.t === "bye" && f.reason === "shutdown");
			assert.ok(hub.frames.indexOf(bye) > hub.frames.findIndex((f) => f.t === "reply" && f.reqId === r.reqId), "reply before bye");
			const auth = await hub.waitFor(ofType("auth"));
			assert.equal(auth.session.id, forked.sessionId);
			assert.deepEqual(auth.session.parent, { sessionId: oldSessionId, entryId: u2.id });
			assert.deepEqual(auth.session.caps, ["rewind", "attachment_upload", "attachment_receipts", "model_defaults"]);
			const snap = await hub.waitFor((f) => f.t === "snapshot" && hub.frames.indexOf(f) > hub.frames.indexOf(auth));
			assert.deepEqual(snap.items.map((i) => i.k), ["user", "assistant"]);
			assert.equal(snap.items[0].id, u1.id);
			const st = (await pi.request({ type: "get_state" })).data;
			assert.equal(st.sessionId, forked.sessionId);
			const entries = entriesOf(st.sessionFile);
			assert.equal(entries[0].parentSession, sessionFile);
			assert.deepEqual(entries.filter((e) => e.customType === "rc-origin").map((e) => e.data), [{ sessionId: oldSessionId, entryId: u2.id, forSession: forked.sessionId }]);
			assert.ok(!readFileSync(sessionFile, "utf8").includes("rc-origin"), "nothing written to the source");
			assert.equal(hub.authed().length, 1);
			forked.file = st.sessionFile;
		});

		await step("fork: every later attach carries parent; a session pi forked before this feature, or with a copied origin, sends its header's source id alone", async () => {
			hub.mark();
			hub.closeAll(1012, "restart");
			assert.deepEqual((await hub.waitFor(ofType("auth"), 15_000)).session.parent, { sessionId: oldSessionId, entryId: u2.id });
			// The rc-origin entry stays: it was written for the forked session, not this one (P1-9).
			const lines = entriesOf(forked.file);
			lines[0] = { ...lines[0], id: "0199aaaa-older-fork" };
			const old = join(oldForkDir, "older-fork.jsonl");
			writeFileSync(old, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
			hub.mark();
			const p = startPi({ agentDir, args: ["--rc", "--session", old] });
			const auth = await hub.waitFor(ofType("auth"), 15_000);
			assert.equal(auth.session.id, "0199aaaa-older-fork");
			assert.deepEqual(auth.session.parent, { sessionId: oldSessionId });
			assert.equal(await p.close(), 0);
			assert.deepEqual(p.errors, []);
		});

		await step("another extension's /rc-tree; no --rc and no /rc choice in the copied history: rewind of the leaf goes back, a fork attaches", async () => {
			const other = join(oldForkDir, "other-rc-tree.ts");
			writeFileSync(other, `export default function (pi) { pi.registerCommand("rc-tree", { description: "another extension", handler: async () => {} }); }\n`);
			const a1 = entriesOf(sessionFile).find((e) => e.parentId === u1.id && e.message?.role === "assistant");
			const header = { ...entriesOf(sessionFile)[0], id: "0199bbbb-leaf-user" };
			delete header.parentSession;
			const u = { ...entryOf(sessionFile, u1.id), parentId: null };
			const last = { type: "message", id: "0000feed", parentId: a1.id, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "Go back from here." }], timestamp: Date.now() } };
			const file = join(oldForkDir, "leaf-user.jsonl");
			writeFileSync(file, [header, u, a1, last].map((l) => JSON.stringify(l)).join("\n") + "\n");
			hub.mark();
			const p = startPi({ agentDir, args: ["--session", file], extensions: [REPO, PROBE, other] });
			try {
				await p.request({ type: "get_state" });
				await sleep(500);
				assert.ok(!hub.since().some((f) => f.t === "auth"), "not attached without a choice");
				await p.prompt("/rc on");
				assert.equal((await hub.waitFor(ofType("auth"), 15_000)).session.id, "0199bbbb-leaf-user");
				await hub.waitFor(ofType("snapshot"));
				hub.mark();
				const r = await hub.cmd({ t: "rewind", entryId: "0000feed" });
				assert.deepEqual({ ok: r.ok, error: r.error, text: r.data?.text }, { ok: true, error: undefined, text: "Go back from here." });
				const snap = await hub.waitFor(ofType("snapshot"));
				assert.deepEqual(snap.items.map((i) => i.id), [u1.id, a1.id], "landed before the leaf message (P1-6)");
				const rc = entriesOf(file).filter((e) => e.customType === "rc");
				assert.equal(rc.length, 1, "the /rc on choice is at the old tail; a fork before the first message copies none of it");
				hub.mark();
				const f = await hub.cmd({ t: "fork", entryId: u1.id });
				assert.equal(f.ok, true, f.error);
				assert.equal(f.data.text, u.message.content.find((b) => b.type === "text").text);
				const auth = await hub.waitFor((x) => x.t === "auth" && x.session.id === f.data.sessionId, 15_000);
				assert.deepEqual(auth.session.parent, { sessionId: "0199bbbb-leaf-user", entryId: u1.id });
				const sids = () => hub.authed().map((x) => x.sid.split(":").slice(1).join(":"));
				await hub.until(() => sids().includes(f.data.sessionId) && !sids().includes("0199bbbb-leaf-user"), 5000, "the new session attached, the old one gone");
				assert.equal((await p.request({ type: "get_state" })).data.sessionId, f.data.sessionId, "pi did not exit");
			} finally {
				assert.equal(await p.close(), 0);
			}
			assert.deepEqual(p.errors, []);
		});
		assert.deepEqual(pi.errors, []);
	} finally {
		try { await pi?.close(); } finally {
			await hub?.stop();
			rmSync(agentDir, { recursive: true, force: true });
			rmSync(oldForkDir, { recursive: true, force: true });
		}
	}
}

const ONLY_FILES = argv.includes("--only-files");
const ONLY_SHELLS = argv.includes("--only-shells");
const ONLY_SUBAGENTS = argv.includes("--only-subagents");
const SKIP_SUBAGENTS = argv.includes("--skip-subagents");
const ONLY_REWIND = argv.includes("--only-rewind");
const ONLY = ONLY_FILES || ONLY_SHELLS || ONLY_SUBAGENTS || ONLY_REWIND;
if (!ONLY) await runE2eSuite("remote-control setup/teardown", main, results);
if (!SKIP_SUBAGENTS && (!ONLY || ONLY_SUBAGENTS)) await runE2eSuite("subagents setup/teardown", subagentsMain, results);
if (!ONLY || ONLY_SHELLS) await runE2eSuite("shells setup/teardown", shellsMain, results);
if (!ONLY || ONLY_FILES) await runE2eSuite("files setup/teardown", filesMain, results);
if (!ONLY || ONLY_REWIND) await runE2eSuite("rewind setup/teardown", rewindMain, results);
const failed = results.filter((r) => !r.ok).length;
const skipped = results.filter((r) => r.skipped).length;
console.log(`\n${results.length - failed - skipped}/${results.length} steps passed${skipped ? `, ${skipped} skipped` : ""}${failed ? `, ${failed} failed` : ""}`);
process.exitCode = failed || !results.length ? 1 : 0;
