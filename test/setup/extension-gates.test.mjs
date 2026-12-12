import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { piCodingAgent } from "../shells/pi-modules.ts";
import { formatBootstrapCommand } from "../../lib/setup.mjs";

const repo = new URL("../../", import.meta.url).href;
registerHooks({ resolve(name, ctx, next) {
	// Pi substitutes its compatibility view when it loads an extension.
	if (ctx.parentURL?.startsWith(repo)) {
		if (name === "@earendil-works/pi-ai") return next(new URL("./core/extensions/pi-ai-extension-view.js", piCodingAgent).href, ctx);
		if (name === "typebox") return next(name, { ...ctx, parentURL: piCodingAgent });
	}
	return next(name, ctx);
} });
const { default: cliproxyapi } = await import("../../extensions/cliproxyapi.ts");
const { default: websearch } = await import("../../extensions/websearch.ts");
const { default: shells } = await import("../../extensions/shells.ts");
const { default: remoteControl } = await import("../../extensions/remote-control.ts");

function env(t, name, value) {
	const before = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	t.after(() => {
		if (before === undefined) delete process.env[name];
		else process.env[name] = before;
	});
}

function agent(t, emptyHome = true) {
	const dir = mkdtempSync(join(tmpdir(), "pi-extension-gates-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	env(t, "PI_CODING_AGENT_DIR", dir);
	if (emptyHome) {
		// The no-file fixtures also need an empty default agent directory.
		env(t, "HOME", dir);
		env(t, "USERPROFILE", dir);
	}
	return dir;
}

const inactive = new Proxy({}, { get: (_target, name) => assert.fail(`unexpected extension API call: ${String(name)}`) });

test("cliproxyapi and websearch register nothing without cliproxy.json, even with proxy env overrides", async (t) => {
	agent(t);
	env(t, "CLIPROXY_BASE_URL", "https://proxy.example");
	env(t, "CLIPROXY_API_KEY", "fixture");
	const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected fetch"); });
	await cliproxyapi(inactive);
	websearch(inactive);
	assert.equal(fetch.mock.callCount(), 0);
});

test("cliproxyapi gives one baseUrl notice for a key-only file; websearch stays off", async (t) => {
	const dir = agent(t);
	const file = join(dir, "cliproxy.json");
	writeFileSync(file, JSON.stringify({ apiKey: "fixture" }));
	env(t, "CLIPROXY_BASE_URL", "https://proxy.example");
	const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected fetch"); });
	const handlers = [];
	await cliproxyapi({ on(event, fn) { assert.equal(event, "session_start"); handlers.push(fn); } });
	websearch(inactive);
	const notices = [];
	for (const run of handlers) run({}, { ui: { notify: (message) => notices.push(message) } });
	assert.deepEqual(notices, [`CLIProxy: set baseUrl in ${file}`]);
	assert.equal(fetch.mock.callCount(), 0);
});

test("cliproxyapi and websearch are enabled by the effective pi agent directory", async (t) => {
	const dir = agent(t);
	writeFileSync(join(dir, "cliproxy.json"), JSON.stringify({ apiKey: "fixture", baseUrl: "http://192.0.2.10:8317/v1/" }));
	env(t, "CLIPROXY_BASE_URL", undefined);
	env(t, "CLIPROXY_API_KEY", undefined);
	const requests = [];
	t.mock.method(globalThis, "fetch", (url) => {
		requests.push(url);
		return Response.json({ data: [{ id: "test-model", owned_by: "anthropic" }] });
	});
	const commands = [], tools = [], providers = [];
	const pi = {
		on() {}, registerCommand: (name) => commands.push(name), registerTool: ({ name }) => tools.push(name),
		registerProvider: (name, { baseUrl, models }) => providers.push([name, baseUrl, models.map((m) => m.id)]),
	};
	await cliproxyapi(pi);
	websearch(pi);
	assert.deepEqual(requests, ["http://192.0.2.10:8317/v1/models"]);
	assert.deepEqual(providers, [["cliproxy", "http://192.0.2.10:8317/v1", ["test-model"]]]);
	assert.deepEqual(commands, ["cliproxy-refresh", "websearch"]);
	assert.deepEqual(tools, ["web_search", "web_fetch"]);
});

test("both proxy extensions fall back only when the effective file has no key", async (t) => {
	const dir = agent(t, false);
	const home = join(dir, "fixture-home");
	const def = join(home, ".pi", "agent");
	const homedir = t.mock.method(os, "homedir", () => home);
	syncBuiltinESMExports();
	t.after(() => {
		homedir.mock.restore();
		syncBuiltinESMExports();
	});
	mkdirSync(def, { recursive: true });
	writeFileSync(join(def, "cliproxy.json"), JSON.stringify({ apiKey: "fixture-home-key", baseUrl: "https://default-proxy.example" }));
	const file = join(dir, "cliproxy.json");
	env(t, "CLIPROXY_API_KEY", undefined);
	env(t, "CLIPROXY_BASE_URL", undefined);
	const fetch = t.mock.method(globalThis, "fetch", () => Response.json({ data: [{ id: "test-model" }] }));
	writeFileSync(file, JSON.stringify({ apiKey: "fixture-active-key" }));
	const notices = [];
	await cliproxyapi({ on(event, fn) { assert.equal(event, "session_start"); fn({}, { ui: { notify: (message) => notices.push(message) } }); } });
	websearch(inactive);
	assert.deepEqual(notices, [`CLIProxy: set baseUrl in ${file}`]);
	assert.equal(fetch.mock.callCount(), 0);

	writeFileSync(file, JSON.stringify({ baseUrl: "https://active-proxy.example" }));
	const tools = new Map(), providers = [];
	const pi = {
		on() {}, registerCommand() {},
		registerProvider: (name, { baseUrl }) => providers.push([name, baseUrl]),
		registerTool: (tool) => tools.set(tool.name, tool),
	};
	await cliproxyapi(pi);
	websearch(pi);
	assert.deepEqual(providers, [["cliproxy", "https://default-proxy.example/v1"]]);
	assert.deepEqual([...tools.keys()], ["web_search", "web_fetch"]);
	fetch.mock.mockImplementation(() => Response.json({ content: [{ type: "text", text: "answer" }] }));
	await tools.get("web_search").execute("call", { query: "test" });
	assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), ["https://default-proxy.example/v1/models", "https://default-proxy.example/v1/messages"]);
});

const fileKey = "fixture-key.*";
const envKey = `${fileKey}-override`;
const reflected = `${envKey} and ${fileKey} and ${envKey}`;
const cleanReflection = "[key] and [key] and [key]";

function proxyAgent(t) {
	const dir = agent(t, false);
	writeFileSync(join(dir, "cliproxy.json"), JSON.stringify({ apiKey: fileKey, baseUrl: "https://proxy.example" }));
	env(t, "CLIPROXY_API_KEY", envKey);
	env(t, "CLIPROXY_BASE_URL", undefined);
}

test("cliproxyapi redacts reflected keys in startup and refresh diagnostics", async (t) => {
	proxyAgent(t);
	const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error(`transport error: ${reflected}`); });
	const { pi, handlers, commands } = fakePi();
	const { ctx, notices } = fakeContext();
	await cliproxyapi(pi);
	await handlers.get("session_start")({}, ctx);
	await commands.get("cliproxy-refresh")("", ctx);
	fetch.mock.mockImplementation(() => new Response("unavailable", { status: 503 }));
	await commands.get("cliproxy-refresh")("", ctx);
	assert.deepEqual(notices, [
		`cliproxy: no models registered (cache (transport error: ${cleanReflection}))`,
		`cliproxy: refresh failed (cache (transport error: ${cleanReflection}))`,
		"cliproxy: refresh failed (cache (GET /v1/models -> HTTP 503))",
	]);
});

test("websearch redacts both keys from HTTP errors, exception messages, fallback text and result details", async (t) => {
	proxyAgent(t);
	const tools = new Map();
	websearch({ registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {} });
	const search = tools.get("web_search");
	const tail = "x".repeat(300);
	const fetch = t.mock.method(globalThis, "fetch", (url) => {
		if (url.endsWith("/messages")) return new Response(`rejected ${reflected} ${tail}`, { status: 429 });
		throw new Error(`transport error: ${reflected}`);
	});
	const expectedHttp = `HTTP 429: rejected ${cleanReflection} ${tail}`.slice(0, 200);
	const failures = [`claude: ${expectedHttp}`, `codex: transport error: ${cleanReflection}`];
	await assert.rejects(search.execute("call", { query: "test" }), { message: `All web search backends failed:\n${failures.join("\n")}` });
	fetch.mock.mockImplementationOnce(() => new Response(`${"x".repeat(183)}${envKey}`, { status: 429 }));
	await assert.rejects(search.execute("call", { query: "test" }), {
		message: `All web search backends failed:\nclaude: HTTP 429: ${"x".repeat(183)}[key]\n${failures[1]}`,
	});
	fetch.mock.mockImplementation((url) => url.endsWith("/messages")
		? new Response(`rejected ${reflected} ${tail}`, { status: 429 })
		: Response.json({ model: envKey, usage: { output_tokens: fileKey }, output: [{ type: "message", content: [{
			type: "output_text", text: `answer: ${reflected}`,
			annotations: [{ type: "url_citation", url: `https://source.example/${envKey}`, title: fileKey }],
		}] }] }));
	const updates = [];
	const result = await search.execute("call", { query: "test" }, undefined, (update) => updates.push(update));
	assert.ok(result.content[0].text.startsWith(`(fell back after: ${failures[0]})\n\nanswer: ${cleanReflection}`));
	assert.deepEqual(result.details.failures, failures.slice(0, 1));
	assert.deepEqual(result.details.sources, [{ url: "https://source.example/[key]", title: "[key]" }]);
	assert.equal(result.details.model, "[key]");
	assert.ok(!JSON.stringify({ result, updates }).includes(fileKey));
});

test("shells on win32 installs no wrappers, tools, commands or event handlers", () => {
	shells(inactive, "win32");
});

function fakePi() {
	const handlers = new Map(), commands = new Map(), tools = [], bus = [];
	return {
		handlers, commands, tools, bus,
		pi: {
			on: (event, fn) => handlers.set(event, fn), registerCommand: (name, def) => commands.set(name, def.handler),
			registerFlag() {}, getFlag() {}, registerTool: ({ name }) => tools.push(name), getThinkingLevel: () => "off",
			events: { on(name) { bus.push(name); return () => {}; }, emit() {} },
		},
	};
}

function fakeContext(entries = []) {
	const notices = [];
	const ctx = {
		mode: "rpc", cwd: "C:\\Projects\\fixture", isIdle: () => true, hasPendingMessages: () => false, getContextUsage() {},
		sessionManager: { getEntries: () => entries, getBranch: () => entries, getSessionId: () => "session", getSessionFile: () => null, getSessionName() {} },
		ui: { notify: (message) => notices.push(message), setStatus() {} },
	};
	return { ctx, notices };
}

function fakeSocket(t) {
	const outbound = [];
	let socket;
	t.mock.method(globalThis, "WebSocket", function () {
		socket = Object.assign(new EventTarget(), {
			readyState: 1,
			send: (raw) => outbound.push(JSON.parse(raw)),
			close() { this.readyState = 3; this.dispatchEvent(new Event("close")); },
			receive(frame) { this.onmessage({ data: JSON.stringify(frame) }); },
		});
		return socket;
	});
	return { outbound, get socket() { return socket; } };
}

function win32Session(t, entries, configure = () => {}) {
	const dir = agent(t, false);
	writeFileSync(join(dir, "remote-control.json"), JSON.stringify({ hubUrl: "http://hub.example", deviceId: "d_1", token: "fixture", autoEnable: true }));
	const wire = fakeSocket(t);
	const api = fakePi();
	api.pi.getFlag = () => true;
	const { ctx } = fakeContext(entries);
	configure(api, ctx, dir);
	remoteControl(api.pi, "win32");
	api.handlers.get("session_start")({}, ctx);
	t.after(() => api.handlers.get("session_shutdown")({}, ctx));
	assert.ok(wire.socket);
	wire.socket.onopen();
	wire.socket.receive({ t: "ready", features: ["files", "shells", "subagents", "attachment_upload"], viewers: 1 });
	return { ...api, ctx, ...wire };
}

test("remote-control on win32 attaches and snapshots but registers no send_file and does not offer POSIX capabilities", async (t) => {
	const file = { id: `f${"0".repeat(32)}`, name: "fixture.txt", size: 1, type: "text/plain" };
	const entries = [
		{ type: "message", id: "msg", message: { role: "assistant", content: [{ type: "toolCall", id: "call", name: "send_file", arguments: { path: file.name } }] } },
		{ type: "message", id: "result", message: { role: "toolResult", toolCallId: "call", toolName: "send_file", content: [{ type: "text", text: "sent" }], details: { file } } },
	];
	const { tools, bus, socket, outbound } = win32Session(t, entries);
	assert.deepEqual(tools, []);
	assert.deepEqual(outbound.find((f) => f.t === "auth")?.session.caps, ["rewind"]);
	const block = outbound.find((f) => f.t === "snapshot")?.items[0]?.blocks[0];
	assert.equal(block?.name, "send_file");
	assert.equal(block.file, undefined, "a restored send_file result must not advertise a file on Windows");
	assert.deepEqual(bus, ["idle-compact:committed"]);
	for (const [reqId, cmd] of [
		["files", { t: "file_read", file: file.id, offset: 0, length: 1 }],
		["shells", { t: "shell_get", job: "s1" }],
		["subs", { t: "sub_get", id: "fixture" }],
		["attachment", { t: "attachment_begin", upload: `u${"0".repeat(32)}`, files: [{ name: "fixture.txt", size: 0 }] }],
	]) socket.receive({ t: "cmd", reqId, cmd });
	await new Promise(setImmediate);
	assert.deepEqual(Object.fromEntries(outbound.filter((f) => f.t === "reply").map(({ reqId, ok, error }) => [reqId, { ok, error }])), {
		files: { ok: false, error: "bad_request" },
		shells: { ok: false, error: "Shells are not available in this session" },
		subs: { ok: false, error: "Subagents are not available in this session" },
		attachment: { ok: false, error: "Attachment uploads are not available on this connection." },
	});
	assert.ok(outbound.every((f) => !["shells", "subs"].includes(f.t)));
});

test("remote-control win32 keeps snapshot, custom note and live tool text but omits their run links", (t) => {
	const toolName = "subagent";
	const toolResult = (text) => ({ content: [{ type: "text", text }], details: { runId: "fixture-run" } });
	const note = (id) => ({ type: "custom_message", id, display: true, customType: "subagent_supervisor_request", ...toolResult(id) });
	const msg = (id) => ({ role: "assistant", content: [{ type: "toolCall", id, name: toolName, arguments: {} }] });
	const entries = [
		{ type: "message", id: "saved-msg", message: msg("saved-call") },
		{ type: "message", id: "saved-result", message: { role: "toolResult", toolCallId: "saved-call", ...toolResult("saved output") } },
		note("saved note"),
	];
	const { handlers, ctx, outbound } = win32Session(t, entries);
	const items = outbound.find((f) => f.t === "snapshot").items;
	assert.equal(items[0].blocks[0].out, "saved output");
	assert.equal(items[1].text, "saved note");
	assert.equal(items[0].blocks[0].run, undefined);
	assert.equal(items[1].run, undefined);
	entries.push(note("live note"));
	handlers.get("turn_end")({}, ctx);
	const liveNote = outbound.find((f) => f.t === "add" && f.item.k === "note").item;
	assert.equal(liveNote.text, "live note");
	assert.equal(liveNote.run, undefined);
	const event = { toolName, toolCallId: "live-call" }, message = msg(event.toolCallId);
	handlers.get("message_start")({ message }, ctx);
	handlers.get("tool_execution_start")(event, ctx);
	handlers.get("tool_execution_update")({ ...event, partialResult: toolResult("progress") }, ctx);
	handlers.get("tool_execution_end")({ ...event, result: toolResult("finished") }, ctx);
	handlers.get("message_end")({ message }, ctx);
	const liveTools = outbound.filter((f) => f.t === "tool" && f.id === event.toolCallId);
	assert.ok(liveTools.some((f) => f.out === "progress"));
	assert.ok(liveTools.some((f) => f.out === "finished"));
	assert.ok(liveTools.every((f) => !Object.hasOwn(f, "run")));
	const final = outbound.findLast((f) => f.t === "set").item.blocks[0];
	assert.equal(final.out, "finished");
	assert.equal(final.run, undefined);
});

test("remote-control win32 rewind and fork invoke their own internal command for a saved session despite path spelling", async (t) => {
	const own = fileURLToPath(new URL("../../extensions/remote-control.ts", import.meta.url));
	const alias = "c:\\EXTENS~1\\remote-control.ts";
	const other = "C:\\Projects\\other.ts";
	const native = t.mock.method(realpathSync, "native", (file) => ({
		[alias]: "c:\\Extensions\\remote-control.ts", [own]: "C:\\EXTENSIONS\\Remote-Control.ts", [other]: other,
	})[file]);
	const entries = [{ type: "message", id: "user", parentId: null, message: { role: "user", content: "fixture question" } }];
	const calls = [];
	const { socket, outbound } = win32Session(t, entries, ({ pi, commands }, ctx, dir) => {
		const file = join(dir, "saved.jsonl");
		writeFileSync(file, "");
		Object.assign(ctx.sessionManager, { getSessionFile: () => file, getSessionDir: () => dir, getLeafId: () => null });
		ctx.navigateTree = async (id) => { calls.push(["rewind", id]); return { cancelled: false }; };
		ctx.fork = async (id) => { calls.push(["fork", id]); return { cancelled: true }; };
		pi.getCommands = () => [
			{ name: "rc-tree:1", source: "extension", sourceInfo: { path: other } },
			{ name: "rc-tree:2", source: "extension", sourceInfo: { path: alias } },
		];
		pi.sendUserMessage = (text) => {
			const [name, args] = text.split(/ (.*)/s);
			assert.equal(name, "/rc-tree:2");
			void commands.get("rc-tree")(args, ctx);
		};
	});
	for (const t of ["rewind", "fork"]) {
		socket.receive({ t: "cmd", reqId: t, cmd: { t, entryId: "user" } });
		await new Promise(setImmediate);
	}
	assert.deepEqual(calls, [["rewind", "user"], ["fork", "user"]]);
	assert.ok(native.mock.calls.some(({ arguments: [file] }) => file === alias));
	assert.ok(native.mock.calls.some(({ arguments: [file] }) => file === own));
	assert.equal(outbound.find((f) => f.reqId === "rewind").ok, true);
	assert.equal(outbound.find((f) => f.reqId === "fork").error, "Another extension cancelled this.");
});

test("remote-control status uses the attached pairing until the pairing poll detaches an unusable replacement", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const notices = [];
	let file;
	const { ctx, commands, socket } = win32Session(t, [], (_api, c, dir) => {
		c.ui.notify = (message, type) => notices.push({ message, type });
		file = join(dir, "remote-control.json");
	});
	const saved = { version: 1, hubUrl: "https://127.0.0.1:1", deviceId: "d_new", token: "fixture-new" };
	const hubPin = `sha256/${"A".repeat(43)}`;
	writeFileSync(file, JSON.stringify({ ...saved, hubPin }));
	await commands.get("rc")("status", ctx);
	assert.match(notices.at(-1).message, /^Hub transport: plain HTTP \(LAN\)$/m);
	assert.match(notices.at(-1).message, /\(d_1\)/);

	writeFileSync(file, JSON.stringify(saved)); // HTTPS without a pin cannot attach.
	t.mock.timers.tick(1000);
	await new Promise(setImmediate);
	assert.equal(socket.readyState, 3, "the old connection is retired even if its replacement is unusable");
	assert.deepEqual(notices.filter(n => n.type === "warning"), [{
		message: "Pi Remote: saved pairing changed; this session is detached. Check the pairing and run /rc on.", type: "warning",
	}]);

	writeFileSync(file, JSON.stringify({ ...saved, hubPin }));
	await commands.get("rc")("status", ctx);
	assert.match(notices.at(-1).message, /^Remote control: detached\n/);
	assert.match(notices.at(-1).message, /^Hub transport: TLS, pinned sha256\/AAAAAAAA…$/m);
});

test("remote-control first pairing requires a URL and makes no request without it", async (t) => {
	agent(t);
	const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected fetch"); });
	const { pi, commands } = fakePi();
	const { ctx, notices } = fakeContext();
	remoteControl(pi, "win32");
	await commands.get("rc")("pair K7QF-3MXD", ctx);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /hub URL is needed; use \/rc pair <url> <code>/);
	assert.equal(fetch.mock.callCount(), 0);
});

test("remote-control code-only re-pair uses the stored hub URL and keeps auto-enable", async (t) => {
	const dir = agent(t, false);
	const file = join(dir, "remote-control.json");
	writeFileSync(file, JSON.stringify({ version: 1, hubUrl: "http://hub.example/pi", deviceId: "d_old", token: "fixture-old", autoEnable: true }));
	const fetch = t.mock.method(globalThis, "fetch", () => Response.json({ deviceId: "d_new", token: "fixture-new" }));
	const { pi, commands } = fakePi();
	const { ctx } = fakeContext();
	ctx.mode = "print";
	remoteControl(pi, "win32");
	await commands.get("rc")("pair K7QF-3MXD", ctx);
	assert.equal(fetch.mock.callCount(), 1);
	const [url, req] = fetch.mock.calls[0].arguments;
	assert.equal(url, "http://hub.example/pi/pair");
	assert.equal(JSON.parse(req.body).code, "K7QF-3MXD");
	const { hubUrl, deviceId, autoEnable, token } = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual({ hubUrl, deviceId, autoEnable, token }, { hubUrl: "http://hub.example/pi", deviceId: "d_new", autoEnable: true, token: "fixture-new" });
});

test("setup-check remediation quotes native paths for PowerShell or Bash", () => {
	assert.equal(formatBootstrapCommand("C:\\Users\\O'Neil\\pi setup\\bootstrap.mjs", "win32"), "node 'C:\\Users\\O''Neil\\pi setup\\bootstrap.mjs'");
	assert.equal(formatBootstrapCommand("/home/o'neil/pi setup/bootstrap.mjs", "linux"), "node '/home/o'\\''neil/pi setup/bootstrap.mjs'");
});
