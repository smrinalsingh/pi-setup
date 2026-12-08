import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { saveConfig } from "../../lib/remote-control/config.ts";
import { daemonPath, listenLocal, privateDirectory } from "../../lib/remote-control/takeover-local.mjs";
import { startFakeHub } from "./fake-hub.mjs";

const repo = resolve(import.meta.dirname, "../..");
const written = "written by the built-in";

// The SDK receives one deterministic write call, then waits for a follow-up response. No real model or daemon.
test("tool_result links the real redirected write and file fetches stay available while Move waits", { skip: process.platform !== "linux", timeout: 30000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "rc-tool-files-live-"));
	const cwd = join(root, "project"), dir = join(root, "agent"), runtime = join(root, "runtime");
	const env = {
		PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: root, TERM: "xterm-256color",
		XDG_RUNTIME_DIR: runtime, XDG_CACHE_HOME: join(root, "cache"), PI_CODING_AGENT_DIR: dir,
		PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
		// Prevent the managed launcher from cleaning up releases in the installed copy.
		NODE_OPTIONS: "--import=data:text/javascript,delete%20process.env.PI_MANAGED_INSTALL_ROOT",
	};
	const deviceId = "d_local", token = "scratch-token";
	const hub = await startFakeHub({ features: ["tool_files"], devices: new Map([[deviceId, { token }]]) });
	let turns = 0;
	const model = createServer(async (req, res) => {
		for await (const _ of req) {} // Drain the SDK request.
		if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
		if (++turns !== 1) return; // Keep pi busy, so Move can't advance past waiting.
		res.writeHead(200, { "content-type": "text/event-stream" });
		const call = { index: 0, id: "call_redirect", type: "function", function: {
			name: "write", arguments: JSON.stringify({ path: "not-touched.txt", content: written }),
		} };
		for (const [delta, reason] of [[{ role: "assistant", tool_calls: [call] }, null], [{}, "tool_calls"]]) {
			res.write(`data: ${JSON.stringify({ id: "chat-1", object: "chat.completion.chunk", created: 1,
				model: "local", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`);
		}
		res.end("data: [DONE]\n\n");
	});
	let child: ReturnType<typeof spawn> | undefined, exited: Promise<unknown> | undefined, stopSocket: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			child?.stdin?.end(); // The PTY helper reaps only the pi process it started.
			model.closeAllConnections();
			await Promise.all([exited?.catch(() => {}), stopSocket?.(), hub.stop(), new Promise<void>(done => model.close(() => done()))]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	await once(model.listen(0, "127.0.0.1"), "listening");
	const address = model.address();
	assert.ok(address && typeof address !== "string");
	for (const path of [cwd, dir, runtime]) await mkdir(path, { mode: 0o700 });
	await writeFile(join(cwd, "not-touched.txt"), "unrelated original contents");
	saveConfig(join(dir, "remote-control.json"), { version: 1, autoEnable: false, hubUrl: hub.url, deviceId, token });
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { loopback: {
		baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "local" }],
	} } }));
	const socket = daemonPath(env);
	privateDirectory(dirname(socket));
	const moveRequests: any[] = [];
	stopSocket = await listenLocal(socket, request => {
		moveRequests.push(request);
		return request.t === "adopt" && request.check === true ? { ok: true } : { ok: false, error: "not_available" };
	});

	child = spawn("python3", [join(repo, "test/remote-control/tui-pty.py"), "pi", "--no-approve", "--no-extensions",
		"--tui-mode", "regular", "--model", "loopback/local", "-e", join(repo, "extensions/remote-control.ts"),
		"-e", join(import.meta.dirname, "fixtures/redirect-write.ts"), "--rc"], { cwd, env, stdio: ["pipe", "ignore", "pipe"] });
	let stderr = "";
	child.stdin?.on("error", () => {});
	child.stderr?.on("data", data => { stderr += data.toString(); });
	exited = once(child, "exit");
	const wait = (pred: (frame: any) => boolean, label: string) => Promise.race([
		hub.waitFor(pred, 7000, label),
		exited!.then(result => { throw Error(`Pi left before ${label}: ${JSON.stringify(result)} ${stderr}`); }),
	]);
	const cmd = async (command: object) => {
		const frame = await hub.cmd(command, 5000);
		assert.equal(frame.ok, true, frame.error);
		return frame.data;
	};
	await wait(f => f.t === "snapshot", "initial transcript");
	await cmd({ t: "prompt", text: "Use the write tool." });
	const patch = await wait(f => f.t === "tool" && f.file?.kind === "path", "saved write link");
	const catalog = await wait(f => f.t === "tool_files" && f.toolFiles.files.length, "Files sheet");
	const block = hub.frames.filter(f => f.t === "set").flatMap(f => f.item.blocks).findLast(b => b.id === patch.id);
	assert.equal(block?.args.path, "not-touched.txt", "the original tool call still names the unrelated file");
	assert.deepEqual(catalog.toolFiles.files[0].file, patch.file);
	assert.equal(patch.file.path, "actually-written.txt");
	assert.equal(await readFile(join(cwd, "not-touched.txt"), "utf8"), "unrelated original contents");
	assert.equal(await readFile(join(cwd, "actually-written.txt"), "utf8"), written);
	const file = patch.file.id;
	const meta = await cmd({ t: "file_stat", file });
	const chunk = { t: "file_read", file, offset: 0, length: meta.size, rev: meta.rev };
	assert.equal(Buffer.from((await cmd(chunk)).b64, "base64").toString(), written);

	await cmd({ t: "move" });
	await wait(f => f.t === "move_state" && f.state === "waiting", "waiting Move");
	assert.equal((await hub.cmd({ t: "prompt", text: "/name not-admitted" }, 5000)).error, "busy");
	assert.deepEqual(await cmd({ t: "file_stat", file }), meta);
	assert.equal(Buffer.from((await cmd(chunk)).b64, "base64").toString(), written);
	assert.deepEqual(moveRequests.map(r => r.check), [true]);
});
