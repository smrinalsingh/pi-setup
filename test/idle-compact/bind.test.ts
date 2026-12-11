import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { buildSessionProjection, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bindIdleCompact } from "../../lib/idle-compact/bind.ts";
import { type Clock } from "../../lib/idle-compact/idle-compactor.ts";
import { hasCompactableHistory } from "../../lib/idle-compact/preflight.ts";
import { idleCompactionAttempt, IDLE_COMPACTION_COMMITTED, markIdleCompaction } from "../../lib/idle-compact/quiet.ts";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from "../../lib/idle-compact/settings.ts";
import { IDLE_COMPACTION_STATE, type IdleCompactionState } from "../../lib/idle-compact/state.ts";

const model = { api: "anthropic-messages", provider: "fixture", id: "model", contextWindow: 800_000 };
const body = { model: model.id, stream: true, max_tokens: 16_000, system: [{ type: "text", cache_control: { type: "ephemeral" } }],
	messages: [{ role: "user", content: [{ type: "text", text: "first", cache_control: { type: "ephemeral" } }] }] };
const usage = { input: 0, cacheWrite: 300_000, cacheWrite1h: 300_000, cacheRead: 0 };
const goodReply = { stopReason: "stop", content: [{ type: "text", text: "checkpoint" }], usage: { input: 20, cacheRead: 80, cacheWrite: 0 } };
const CACHE_MISS_NOTICE = "Idle compaction is off for this session: the summary request did not read the prompt cache.";
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

function fixture(t: TestContext, options: { mode?: string; child?: boolean; settings?: Partial<Settings>; sid?: string; deferPayload?: boolean;
	throwCompact?: boolean; piSettings?: ReturnType<ExtensionAPI["getSettings"]> } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "idle-compact-test-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const file = join(dir, "idle-compact.json");
	if (options.settings) saveSettings(file, { ...DEFAULT_SETTINGS, ...options.settings });
	let now = 100;
	const timers = new Map<() => void, number>();
	const clock: Clock = { now: () => now, after(ms, fn) { timers.set(fn, now + ms); return () => { timers.delete(fn); }; } };
	const advance = async (ms: number) => {
		now += ms;
		for (const [fn, when] of [...timers]) if (when <= now && timers.delete(fn)) fn();
		await flush();
	};
	const events = new Map<string, (...args: any[]) => any>();
	const remote = new Map<string, (v: any) => void>();
	const notes: string[] = [], panel: any[] = [], requests: any[] = [], commits: any[] = [];
	const states: IdleCompactionState[] = [];
	let command: (args: string, ctx: any) => Promise<void>;
	let key: ((s: string) => unknown) | undefined;
	let pending = false, idle = true, sid = options.sid ?? randomUUID();
	let n = 0;
	let leaf: any = null;
	const entries = new Map<string, any>();
	const append = (fields: object) => {
		leaf = { id: String(++n), parentId: leaf?.id ?? null, timestamp: new Date(now).toISOString(), ...fields };
		entries.set(leaf.id, leaf);
		return leaf.id as string;
	};
	const signals = new Map<string, AbortController>();
	let aborts = 0;
	const ctx = {
		mode: options.mode ?? "tui", model: { ...model },
		sessionManager: { getSessionId: () => sid, getLeafId: () => leaf?.id ?? null, getLeafEntry: () => leaf,
			getEntry: (id: string) => entries.get(id), buildSessionProjection: () => buildSessionProjection([...entries.values()], leaf?.id) },
		ui: { notify: (text: string) => notes.push(text), onTerminalInput(fn: typeof key) { key = fn; return () => { key = undefined; }; } },
		isIdle: () => idle, hasPendingMessages: () => pending,
		abort: () => { aborts++; signals.get(commits.at(-1)?.customInstructions)?.abort(); },
		compact: (opts: any) => {
			if (options.throwCompact) throw new Error("fixture refusal");
			commits.push(opts);
			signals.set(opts.customInstructions, new AbortController());
		},
		modelRegistry: { streamSimple(requestModel: unknown, _context: unknown, opts: any) {
			let resolve: (reply: any) => void, reject: () => void;
			const result = new Promise((ok, fail) => { resolve = ok; reject = fail; });
			requests.push({ requestModel, opts, resolve: resolve!, reject: reject! });
			if (!options.deferPayload) opts.onPayload({}, requestModel);
			return { result: () => result };
		} },
	};
	const pi = {
		on: (name: string, fn: (...args: any[]) => any) => events.set(name, fn),
		getSettings: () => options.piSettings ?? { compaction: { keepRecentTokens: 1 } },
		registerCommand: (_name: string, spec: { handler: typeof command }) => { command = spec.handler; },
		events: {
			on: (name: string, fn: (v: any) => void) => { remote.set(name, fn); return () => remote.delete(name); },
			emit: (name: string, v: any) => {
				if (name === IDLE_COMPACTION_COMMITTED) panel.push(v);
				else if (name === IDLE_COMPACTION_STATE) {
					assert.equal(typeof v.sessionId, "string");
					states.push(v.state);
				} else remote.get(name)?.(v);
			},
		},
	};
	bindIdleCompact(pi as unknown as ExtensionAPI, file, clock, options.child ?? false);
	const emit = (name: string, e = {}) => events.get(name)?.(e, ctx);
	emit("session_start");
	const turn = (opts: { usage?: any; body?: unknown; captured?: boolean; aborted?: boolean; settle?: boolean;
		beforeReply?: () => void; beforeSettle?: () => void; input?: string; reply?: string } = {}) => {
		emit("agent_start");
		idle = false;
		emit("turn_start");
		append({ type: "message", message: { role: "user", content: opts.input ?? "fixture prompt" } });
		if (opts.captured ?? true) emit("before_provider_request", { payload: opts.body ?? body });
		opts.beforeReply?.();
		const message = { role: "assistant", api: ctx.model.api, provider: ctx.model.provider, model: ctx.model.id,
			usage: "usage" in opts ? opts.usage : usage, timestamp: n, stopReason: "stop",
			content: [{ type: "text", text: opts.reply ?? "fixture reply" }] };
		emit("message_end", { message });
		append({ type: "message", message });
		idle = true;
		opts.beforeSettle?.();
		if (opts.settle ?? true) emit("agent_settled", { aborted: opts.aborted ?? false });
	};
	const delay = (options.settings?.afterMinutes ?? DEFAULT_SETTINGS.afterMinutes) * 60_000;
	const fire = async () => { await advance(delay); assert.equal(requests.length, 1); };
	const accept = async (reply = goodReply) => { requests.at(-1).resolve(reply); await flush(); };
	const hook = (requestId?: string, signal = signals.get(requestId ?? "")?.signal ?? new AbortController().signal) => emit("session_before_compact", {
		customInstructions: requestId, reason: "manual", signal,
		preparation: { firstKeptEntryId: "cut", tokensBefore: 312_123, isSplitTurn: true,
			fileOps: { read: new Set(["a", "b"]), written: new Set(["b"]), edited: new Set(["c"]) } },
	});
	return { file, ctx, timers, notes, panel, states, requests, commits, turn, advance, delay, fire, accept, hook, emit,
		command: (a = "") => command(a, ctx), key: (s: string) => key?.(s),
		panelPrompt: (other = false) => pi.events.emit("remote-control:owner-prompt", { sessionId: other ? "other" : sid }),
		pending: (queued = true) => { pending = queued; }, busy: () => { idle = false; },
		moveLeaf: () => append({ type: "custom_message" }),
		appendCustom: () => append({ type: "custom" }),
		appendCompaction: (firstKeptEntryId: string) => append({ type: "compaction", firstKeptEntryId, summary: "previous checkpoint", tokensBefore: 10_000 }),
		attempt: () => idleCompactionAttempt(ctx.sessionManager, sid),
		aborts: () => aborts,
		switchSession: () => { sid = randomUUID(); },
	};
}

test("settle schedules from the request, not from response end or settle, and replay times out at 300s", async t => {
	const f = fixture(t, { settings: { afterMinutes: 0.1 } });
	f.turn({ settle: false, beforeReply: () => { void f.advance(1_000); } });
	await f.advance(1_000);
	assert.equal(f.timers.size, 0);
	f.emit("agent_settled");
	assert.deepEqual([...f.timers.values()], [6_100]);
	await f.command();
	assert.match(f.notes.at(-1)!, /dispatch deadline/);
	await f.advance(3_999);
	assert.equal(f.requests.length, 0);
	await f.advance(1);
	assert.equal(f.requests.length, 1);
	await f.advance(299_999);
	assert.equal(f.requests[0].opts.signal.aborted, false);
	await f.advance(1);
	assert.equal(f.requests[0].opts.signal.aborted, true);
	await f.command();
	assert.match(f.notes.at(-1)!, /timed out/);
	await f.accept();
	assert.equal(f.commits.length, 0);
});

const noArm: [string, (f: ReturnType<typeof fixture>) => void, Parameters<typeof fixture>[1]?][] = [
	["print mode", f => f.turn(), { mode: "print" }],
	["JSON mode", f => f.turn(), { mode: "json" }],
	["subagent child", f => f.turn(), { child: true }],
	["disabled", f => f.turn(), { settings: { enabled: false } }],
	["aborted settle", f => f.turn({ aborted: true })],
	["not idle", f => f.turn({ beforeSettle: f.busy })],
	["queued", f => f.turn({ beforeSettle: f.pending })],
	["dialog", f => { f.emit("ui_prompt_start"); f.turn(); }],
	["no provider request", f => f.turn({ captured: false })],
	["non-Messages route", f => { f.ctx.model.api = "openai-responses"; f.turn(); }],
	["wrong wire model", f => f.turn({ body: { ...body, model: "different" } })],
	["server-side tool", f => f.turn({ body: { ...body, tools: [{ type: "web_search_20250305" }] } })],
	["missing cache usage", f => f.turn({ usage: undefined })],
	["uncached response", f => f.turn({ usage: { input: 300_000, cacheWrite: 0, cacheRead: 0 } })],
	["short cache lifetime", f => f.turn({ usage: { ...usage, cacheWrite1h: 0 } })],
	["mixed cache lifetime", f => f.turn({ usage: { ...usage, cacheWrite1h: 200_000 } })],
	["unknown cache lifetime", f => f.turn({ usage: { ...usage, cacheWrite1h: undefined } })],
	["below token floor", f => f.turn({ usage: { ...usage, cacheWrite: 199_999, cacheWrite1h: 199_999 } })],
	["cached read not establishing lifetime", f => f.turn({ usage: { input: 1, cacheWrite: 0, cacheRead: 300_000 } })],
	["leaf not the captured response", f => f.turn({ beforeSettle: f.moveLeaf })],
];
for (const [name, run, options] of noArm) test(`settle does not arm: ${name}`, t => {
	const f = fixture(t, options);
	run(f);
	assert.equal(f.timers.size, 0);
});

test("RPC arms at half the context window, counting input, reads and writes once", t => {
	const f = fixture(t, { mode: "rpc" });
	f.ctx.model.contextWindow = 200_000;
	f.turn({ usage: { input: 10_000, cacheWrite: 50_000, cacheWrite1h: 50_000, cacheRead: 40_000 } });
	assert.equal(f.timers.size, 1);
});

test("a short write permanently blocks the model in this session, even after later one-hour writes or reload", async t => {
	const f = fixture(t);
	const read = { input: 13, cacheRead: 280_000, cacheWrite: 0 };
	f.turn();
	f.turn({ usage: read });
	assert.equal(f.timers.size, 1);
	f.turn({ usage: { ...usage, cacheWrite1h: 0 } });
	f.turn();
	f.emit("session_shutdown");
	f.emit("session_start");
	f.turn();
	assert.equal(f.timers.size, 0);
	await f.command();
	assert.match(f.notes.at(-1)!, /off for this model until restart.*not one-hour/);
});

const disarmEvents = ["before_agent_start", "agent_start", "turn_start", "model_select", "thinking_level_select", "user_bash",
	"session_before_tree", "session_tree", "session_before_fork", "session_before_switch", "session_before_compact", "session_compact",
	"session_compact_failed", "session_shutdown", "ui_prompt_start", "session_start"];
for (const name of disarmEvents) test(`${name} clears the timer and aborts in-flight replay`, async t => {
	const f = fixture(t);
	f.turn();
	f.emit(name);
	assert.equal(f.timers.size, 0);
	await f.advance(f.delay);
	assert.equal(f.requests.length, 0);
	f.emit("session_start");
	f.turn();
	await f.fire();
	f.emit(name);
	assert.equal(f.requests[0].opts.signal.aborted, true);
	await f.accept();
	assert.equal(f.commits.length, 0);
});

test("TUI ignores terminal reports; RPC has no terminal listener; panel prompts are session scoped", async t => {
	const f = fixture(t);
	f.turn();
	await f.advance(f.delay - 1);
	assert.equal(f.key("\x1b[12;34R"), undefined);
	f.panelPrompt(true);
	await f.advance(1);
	assert.equal(f.requests.length, 1);
	const rpc = fixture(t, { mode: "rpc" });
	rpc.turn();
	await rpc.advance(rpc.delay - 1);
	rpc.key("a");
	await rpc.advance(1);
	assert.equal(rpc.requests.length, 1);
});

for (const [name, act] of [
	["key press", (f: ReturnType<typeof fixture>) => assert.equal(f.key("a"), undefined)],
	["input event", (f: ReturnType<typeof fixture>) => f.emit("input")],
	["panel prompt", (f: ReturnType<typeof fixture>) => f.panelPrompt()],
] as const) test(`${name} postpones an armed timer but stops a replay without retry`, async t => {
	const f = fixture(t);
	f.turn();
	await f.advance(f.delay - 1);
	act(f);
	assert.deepEqual([...f.timers.values()], [100 + f.delay]);
	await f.command();
	assert.match(f.notes.at(-1)!, /timer set for.*dispatch deadline/);
	await f.advance(1);
	assert.deepEqual([...f.timers.values()], [100 + f.delay + 59_999]);
	await f.advance(59_998);
	assert.equal(f.requests.length, 0);
	await f.advance(1);
	assert.equal(f.requests.length, 1);
	act(f);
	assert.equal(f.requests[0].opts.signal.aborted, true);
	await f.accept();
	await f.advance(300_000);
	assert.equal(f.commits.length, 0);
	assert.equal(f.requests.length, 1);
	await f.command();
	assert.match(f.notes.at(-1)!, /no timer.*cancelled by your input/);
});

test("typing over a minute before due does not delay the timer; typing again during postponement does", async t => {
	const f = fixture(t);
	f.turn();
	f.key("a");
	await f.fire();
	const g = fixture(t);
	g.turn({ beforeSettle: () => g.key("a") });
	await g.advance(g.delay - 5_000);
	g.key("b");
	await g.advance(5_000);
	await g.advance(50_000);
	g.key("c");
	await g.advance(5_000);
	assert.equal(g.requests.length, 0);
	assert.deepEqual([...g.timers.values()], [100 + g.delay + 110_000]);
	await g.advance(55_000);
	assert.equal(g.requests.length, 1);
});

test("continued typing cannot postpone beyond latest dispatch, but exactly 60 seconds quiet at latest can dispatch", async t => {
	for (const over of [0, 1]) {
		const f = fixture(t);
		f.turn();
		await f.advance(f.delay - 1_000);
		f.key("a");
		await f.advance(1_000);
		for (const step of [50_000, 50_000, 50_000, 30_000 + over]) {
			await f.advance(step);
			f.key("a");
		}
		await f.advance(30_000 - over);
		assert.deepEqual([...f.timers.values()], [100 + f.delay + 240_000]);
		await f.advance(29_999);
		assert.equal(f.requests.length, 0);
		await f.advance(1);
		assert.equal(f.requests.length, over === 0 ? 1 : 0);
		if (over) {
			assert.equal(f.timers.size, 0);
			await f.command();
			assert.match(f.notes.at(-1)!, /no timer.*too late \(58 min\)/);
		}
	}
});

test("a queued prompt prevents settling from arming and reload invalidates the old capture", t => {
	const f = fixture(t);
	f.turn({ settle: false });
	f.emit("input", { streamingBehavior: "followUp" });
	f.pending();
	f.emit("agent_settled");
	assert.equal(f.timers.size, 0);
	f.pending(false);
	f.turn({ settle: false });
	f.emit("session_shutdown", { reason: "reload" });
	f.emit("session_start");
	f.emit("agent_settled");
	assert.equal(f.timers.size, 0);
	f.turn();
	assert.equal(f.timers.size, 1);
});

test("late timer skips the request after the grace period", async t => {
	const f = fixture(t);
	f.turn();
	await f.advance(f.delay + 240_001);
	assert.equal(f.requests.length, 0);
	assert.deepEqual(f.states, ["armed", null]);
	await f.command();
	assert.match(f.notes.at(-1)!, /Last result: not committed: too late \(58 min\)/);
});

for (const action of ["moveLeaf", "switchSession", "pending", "busy"] as const) test(`replay and commit admission recheck ${action}`, async t => {
	const f = fixture(t);
	f.turn();
	f[action]();
	await f.advance(f.delay);
	assert.equal(f.requests.length, 0);
	const g = fixture(t);
	g.turn();
	await g.fire();
	g[action]();
	await g.accept();
	assert.equal(g.commits.length, 0);
});

test("provider error is silent and has no retry; a new verified settle can try again", async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	const { opts, reject } = f.requests[0];
	assert.equal(opts.maxRetries, 0);
	assert.equal(opts.disableContinuation, true);
	assert.equal(opts.sessionId, f.ctx.sessionManager.getSessionId());
	reject();
	await flush();
	await f.advance(f.delay + 240_000);
	assert.equal(f.requests.length, 1);
	assert.equal(f.commits.length, 0);
	assert.deepEqual(f.notes, []);
	f.turn();
	await f.advance(f.delay);
	assert.equal(f.requests.length, 2);
});

test("cache miss notifies once, survives reload, and on cannot override it", async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	await f.accept({ ...goodReply, usage: { input: 21, cacheRead: 79, cacheWrite: 0 } });
	assert.equal(f.commits.length, 0);
	assert.deepEqual(f.notes, [CACHE_MISS_NOTICE]);
	f.emit("session_shutdown", { reason: "reload" });
	f.emit("session_start");
	await f.command("on");
	assert.match(f.notes.at(-1)!, /off for this session/);
	f.turn();
	await f.advance(f.delay);
	assert.equal(f.requests.length, 1);
	assert.equal(f.notes.filter(n => n === CACHE_MISS_NOTICE).length, 1);
	f.switchSession();
	f.emit("session_start");
	f.turn();
	assert.equal(f.timers.size, 1);
});

test("hook returns nothing for unrelated compaction and cancels its own attempt after disarm", async t => {
	const f = fixture(t);
	assert.equal(f.hook(), undefined);
	f.turn();
	await f.fire();
	await f.accept();
	const id = f.commits[0].customInstructions;
	assert.equal(f.attempt()?.requestId, id);
	assert.equal(f.hook("another compact"), undefined);
	assert.deepEqual(f.hook(id), { cancel: true });
	f.commits[0].onError(new Error("Compaction cancelled"));
	assert.equal(f.attempt(), undefined);
	assert.deepEqual(f.notes, []);
});

for (const action of ["moveLeaf", "switchSession", "pending", "abortSignal"] as const) test(`hook cancels mismatched own attempt: ${action}`, async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	await f.accept();
	const controller = new AbortController();
	if (action === "abortSignal") controller.abort();
	else f[action]();
	assert.deepEqual(f.hook(f.commits[0].customInstructions, controller.signal), { cancel: true });
});

test("hook uses pi's prepared cut even for a split turn and preserves usage and file operations", async t => {
	const f = fixture(t);
	f.turn();
	const grace = 10 * 60_000 + 1;
	await f.advance(grace);
	assert.deepEqual(f.states, ["armed"], "still held after the daemon's default grace time");
	await f.advance(f.delay - grace);
	assert.equal(f.requests.length, 1);
	assert.deepEqual(f.states, ["armed", "running"]);
	await f.accept();
	const attempt = f.commits[0];
	assert.deepEqual(f.states, ["armed", "running"], "no change from replay to native commit");
	f.busy(); // Pi calls the hook during native compaction, so isIdle is false here.
	const result = f.hook(attempt.customInstructions).compaction;
	assert.deepEqual(result, { firstKeptEntryId: "cut", tokensBefore: 312_123, summary: "checkpoint\n\n<read-files>\na\n</read-files>\n\n<modified-files>\nb\nc\n</modified-files>", usage: goodReply.usage,
		details: { readFiles: ["a"], modifiedFiles: ["b", "c"] } });
	attempt.onComplete({ ...result, estimatedTokensAfter: 23_500 });
	assert.deepEqual(f.states, ["armed", "running", null]);
	assert.equal(f.attempt(), undefined);
	assert.equal(f.panel.length, 1);
	assert.equal(f.panel[0].text, f.notes[0]);
	assert.match(f.notes[0], /312k → 24k tokens/);
	await f.command();
	assert.match(f.notes.at(-1)!, /committed.*80\.0% cache read/);
});

test("preflight skips small branches quietly without accumulating failed attempts", async t => {
	const f = fixture(t, { piSettings: {} });
	for (let i = 0; i < 2; i++) {
		f.turn();
		assert.equal(f.timers.size, 1);
		await f.advance(f.delay);
		assert.equal(f.timers.size, 0);
	}
	assert.equal(f.requests.length, 0);
	assert.equal(f.commits.length, 0);
	assert.deepEqual(f.notes, []);
	await f.command();
	assert.match(f.notes.at(-1)!, /on;.*no timer.*not committed: nothing to compact yet/);
});

test("preflight observes the model's kept tail at the boundary, including a split turn", async t => {
	const f = fixture(t, { piSettings: { compaction: { enabled: false, keepRecentTokens: 2,
		modelOverrides: { "fixture/model": { keepRecentTokens: 3 } } } } });
	f.turn({ input: "aaaa", reply: "bbbbbbbb" }); // Exactly three estimated tokens; all are kept.
	await f.advance(f.delay);
	assert.equal(f.requests.length, 0);
	const g = fixture(t, { piSettings: { compaction: { keepRecentTokens: 3 } } });
	g.turn({ input: "aaaa", reply: "bbbbbbbbb" }); // Keep the assistant, but there is a user prefix to summarize.
	await g.fire();
	await g.accept();
	assert.equal(g.commits.length, 1);
});

test("preflight consults the retained branch after compaction, not the discarded history or previous summary", async t => {
	const f = fixture(t, { piSettings: { compaction: { keepRecentTokens: 3 } } });
	f.turn({ input: "a".repeat(8_000), reply: "b" });
	f.appendCompaction(f.ctx.sessionManager.getLeafId());
	assert.equal(hasCompactableHistory(f.ctx.sessionManager, model, () => ({ compaction: { keepRecentTokens: 1 } })), false);
	f.turn({ input: "c", reply: "d" });
	await f.advance(f.delay);
	assert.equal(f.requests.length, 0);
	await f.command();
	assert.match(f.notes.at(-1)!, /nothing to compact yet/);
	f.turn({ input: "e".repeat(8_000), reply: "f" });
	await f.fire();
	await f.accept();
	assert.equal(f.commits.length, 1);
});

for (const error of ["Nothing to compact (session too small)", "Already compacted"]) test(`pre-hook refusal is quiet: ${error}`, async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	await f.accept();
	f.commits[0].onError(new Error(error));
	assert.equal(f.attempt(), undefined);
	assert.deepEqual(f.notes, []);
	assert.deepEqual(f.panel, []);
});

test("/idle-compact status, off, on, min and invalid arguments", async t => {
	const f = fixture(t, { settings: { afterMinutes: 0.1 } });
	f.turn();
	await f.command();
	assert.match(f.notes.at(-1)!, /Idle compaction: on; floor 200,000 tokens; timer set for/);
	await f.command("off");
	assert.match(f.notes.at(-1)!, /off;.*no timer/);
	assert.equal(f.timers.size, 0);
	await f.command("min 50000");
	await f.command("min 49999");
	assert.match(f.notes.at(-1)!, /^Use /);
	assert.deepEqual(loadSettings(f.file), { enabled: false, minTokens: 50_000, afterMinutes: 0.1 });
	await f.command("on");
	assert.equal(loadSettings(f.file).enabled, true);
	assert.equal(f.timers.size, 0);
	f.turn();
	assert.equal(f.timers.size, 1);
});

test("both invisible metadata gaps are accepted and the settled metadata leaf is sealed", async t => {
	const f = fixture(t);
	f.turn({ beforeReply: f.appendCustom, beforeSettle: f.appendCustom });
	await f.fire();
	await f.accept();
	assert.ok(f.hook(f.commits[0].customInstructions)?.compaction);
	const changed = fixture(t);
	changed.turn({ beforeReply: changed.moveLeaf });
	await changed.command();
	assert.equal(changed.timers.size, 0);
	assert.match(changed.notes.at(-1)!, /another entry preceded the reply/);
});

for (const [label, reason, opts] of [
	["floor", "below the floor (152k of 200k)", { usage: { ...usage, cacheWrite: 152_000, cacheWrite1h: 152_000 } }],
	["no write", "no one-hour cache write seen", { usage: { input: 100, cacheRead: 300_000, cacheWrite: 0 } }],
	["fallbacks", "request shape not supported (fallbacks)", { body: { ...body, fallbacks: [] } }],
	["followed reply", "another entry followed the reply", undefined],
] as const) test(`status explains why it did not arm: ${label}`, async t => {
	const f = fixture(t);
	f.turn(opts ?? { beforeSettle: f.moveLeaf });
	await f.command();
	assert.ok(f.notes.at(-1)?.includes(`not armed: ${reason}`));
});

test("a long turn and late auth both preserve the request's latest dispatch time", async t => {
	const f = fixture(t);
	f.turn({ beforeReply: () => { void f.advance(61 * 60_000); } });
	await f.command();
	assert.match(f.notes.at(-1)!, /too late \(61 min\)/);
	assert.equal(f.timers.size, 0);
	const g = fixture(t, { deferPayload: true });
	g.turn();
	await g.fire();
	await g.advance(240_001);
	const { opts, requestModel } = g.requests[0];
	assert.throws(() => opts.onPayload({}, requestModel), /did not dispatch/);
	assert.equal(opts.signal.aborted, true);
	await g.command();
	assert.match(g.notes.at(-1)!, /too late \(58 min\)/);
});

test("the transport consumes the captured body once; timeout clears a pending body without provider settlement", async t => {
	const f = fixture(t, { deferPayload: true });
	f.turn();
	await f.fire();
	const first = f.requests[0];
	assert.equal(first.opts.onPayload({}, first.requestModel).messages.length, 2);
	assert.throws(() => first.opts.onPayload({}, first.requestModel), /did not dispatch/);
	f.turn();
	await f.advance(f.delay);
	const second = f.requests[1];
	await f.advance(300_000);
	assert.equal(second.opts.signal.aborted, true);
	assert.throws(() => second.opts.onPayload({}, second.requestModel), { name: "AbortError" });
	assert.equal(f.timers.size, 0);
	assert.equal(f.aborts(), 0);
});

test("unreadable usage poisons only the matching model; a model change drops positive proof", async t => {
	const f = fixture(t);
	const original = f.ctx.model.id;
	f.turn();
	f.ctx.model = { ...f.ctx.model, id: "another" };
	f.emit("model_select");
	f.ctx.model = { ...f.ctx.model, id: original };
	f.emit("model_select");
	f.turn({ usage: { input: 100, cacheWrite: 0, cacheRead: 300_000 } });
	assert.equal(f.timers.size, 0);
	await f.command();
	assert.match(f.notes.at(-1)!, /no one-hour cache write seen/);
	f.turn({ usage: undefined });
	f.turn();
	assert.equal(f.timers.size, 0);
	await f.command();
	assert.match(f.notes.at(-1)!, /off for this model until restart.*cache usage could not be read/);
	f.ctx.model = { ...f.ctx.model, id: "another" };
	f.emit("model_select");
	f.turn({ body: { ...body, model: "another" } });
	assert.equal(f.timers.size, 1);
});

for (const stopReason of ["length", "toolUse", "error", "aborted", "stop"]) test(`read ratio is checked even for a ${stopReason} reply without summary text`, async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	await f.accept({ ...goodReply, stopReason, content: [], usage: { input: 21, cacheRead: 79, cacheWrite: 0 } });
	assert.deepEqual(f.notes, [CACHE_MISS_NOTICE]);
	assert.equal(f.commits.length, 0);
});

test("a late cold reply still accounts for spend after owner input", async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	f.panelPrompt();
	await f.accept({ ...goodReply, usage: { input: 21, cacheRead: 79, cacheWrite: 0 } });
	assert.deepEqual(f.notes, [CACHE_MISS_NOTICE]);
	assert.equal(f.aborts(), 0);
});

test("two unsuccessful paid attempts mute with one notice and a safe provider status", async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	await f.accept({ ...goodReply, stopReason: "length" });
	await f.command();
	assert.match(f.notes.at(-1)!, /reply cut off at the output limit/);
	f.turn();
	await f.advance(f.delay);
	await f.accept({ ...goodReply, stopReason: "error", errorMessage: "400 never echo provider detail" } as typeof goodReply);
	assert.match(f.notes.at(-1)!, /two attempts did not commit \(last: provider error 400\)/);
	f.turn();
	await f.advance(f.delay);
	assert.equal(f.requests.length, 2);
	assert.equal(f.notes.filter(n => n.startsWith("Idle compaction is off")).length, 1);
});

test("nothing to compact counts as a failed paid attempt; owner input interrupts the streak", async t => {
	const f = fixture(t);
	const attempt = async () => { f.turn(); await f.advance(f.delay); await f.accept(); return f.commits.at(-1); };
	(await attempt()).onError(new Error("Nothing to compact (session too small)"));
	const cancelled = await attempt();
	f.panelPrompt();
	cancelled.onError(new Error("Compaction cancelled"));
	await f.command();
	assert.match(f.notes.at(-1)!, /cancelled by your input/);
	(await attempt()).onError(new Error("Already compacted"));
	assert.equal(f.notes.filter(n => n.startsWith("Idle compaction is off")).length, 0);
	(await attempt()).onError(new Error("Nothing to compact"));
	assert.match(f.notes.at(-1)!, /two attempts did not commit \(last: nothing to compact\)/);
});

for (const activity of ["keypress", "input", "panel", "wake", "custom", "switch", "shutdown"]) test(`${activity} aborts only our native attempt once`, async t => {
	const f = fixture(t);
	f.emit("input");
	assert.equal(f.aborts(), 0);
	f.turn();
	await f.fire();
	await f.accept();
	const attempt = f.commits[0];
	if (activity === "keypress") f.key("\r");
	else if (activity === "panel") f.panelPrompt();
	else if (activity === "wake") f.emit("before_agent_start");
	else if (activity === "custom") f.emit("message_start", { message: { role: "custom" } });
	else if (activity === "switch") f.emit("session_before_switch");
	else if (activity === "shutdown") f.emit("session_shutdown");
	else f.emit("input");
	f.emit("input");
	assert.equal(f.aborts(), 1);
	if (activity === "shutdown") assert.equal(f.attempt(), undefined);
	assert.deepEqual(f.hook(attempt.customInstructions), { cancel: true });
	attempt.onError(new Error("Compaction cancelled"));
	assert.equal(f.attempt(), undefined);
});

test("callback checks the saved summary, mutes on replacement, and releases the exact marker", async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	await f.accept();
	const attempt = f.commits[0];
	const result = f.hook(attempt.customInstructions).compaction;
	const done = f.attempt()!.finished;
	const releaseNew = markIdleCompaction(f.ctx.sessionManager, f.ctx.sessionManager.getSessionId(), "newer");
	attempt.onComplete({ ...result, summary: "replacement" });
	assert.equal(await done, "ended");
	assert.equal(f.attempt()?.requestId, "newer");
	releaseNew("ended");
	assert.equal(f.panel.length, 0);
	assert.match(f.notes.at(-1)!, /off for this session: another extension replaced the summary/);
});

test("a thrown native compact releases the marker without aborting an owner operation", async t => {
	const f = fixture(t, { throwCompact: true });
	f.turn();
	await f.fire();
	await f.accept();
	assert.equal(f.attempt(), undefined);
	assert.equal(f.aborts(), 0);
	await f.command();
	assert.match(f.notes.at(-1)!, /native compaction failed/);
});

test("an unreadable replay usage blocks the model without claiming a measured miss", async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	await f.accept({ ...goodReply, usage: { input: 0, cacheRead: 0, cacheWrite: 0 } });
	assert.deepEqual(f.notes, []);
	await f.command();
	assert.match(f.notes.at(-1)!, /off for this model until restart.*summary cache usage could not be read/);
	f.turn();
	assert.equal(f.timers.size, 0);
});

test("a successful commit resets consecutive paid failures", async t => {
	const f = fixture(t);
	f.turn();
	await f.fire();
	await f.accept({ ...goodReply, stopReason: "length" });
	f.turn();
	await f.advance(f.delay);
	await f.accept();
	const native = f.commits[0];
	native.onComplete({ ...f.hook(native.customInstructions).compaction, estimatedTokensAfter: 1_000 });
	f.turn();
	await f.advance(f.delay);
	await f.accept({ ...goodReply, stopReason: "length" });
	assert.equal(f.notes.filter(n => n.startsWith("Idle compaction is off")).length, 0);
	f.turn();
	assert.equal(f.timers.size, 1);
});
