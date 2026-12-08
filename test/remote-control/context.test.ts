import assert from "node:assert/strict";
import { test } from "node:test";
import { apportion, buildContextBreakdown, type ContextInput, sessionTotals } from "../../lib/remote-control/context.ts";

const chars = (n: number, c = "x") => c.repeat(n);
const usage = (input: number, output: number, total: number) => ({ input, output, cacheRead: 1, cacheWrite: 2, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } });

// Estimates are chars / 4, so lengths below are 4 × the intended raw token estimate.
const messages = [
	{ role: "system", content: "", sections: { preamble: chars(400), tools: chars(80), cwd: chars(20) }, toolsAdded: [{ name: "read", description: "r", parameters: {} }, { name: "write", description: "w", parameters: {} }], timestamp: 1 },
	{ role: "user", content: chars(40), timestamp: 2 },
	{ role: "assistant", content: [{ type: "thinking", thinking: chars(80) }, { type: "text", text: chars(40) }, { type: "toolCall", id: "c", name: "read", arguments: { path: "a" } }], timestamp: 3 },
	{ role: "toolResult", toolCallId: "c", toolName: "read", content: [{ type: "text", text: chars(400) }, { type: "image", data: "x", mimeType: "image/png" }], isError: false, timestamp: 4 },
	// Later system message: removes a section, appends instructions, swaps a tool.
	{ role: "system", content: chars(8), sections: { cwd: null, skills: chars(40) }, toolsRemoved: [{ name: "write" }], toolsAdded: [{ name: "bash", description: "b", parameters: {} }], timestamp: 5 },
	{ role: "custom", customType: "hermes-memory", content: chars(120), display: false, timestamp: 6 },
	{ role: "bashExecution", command: "ls", output: chars(38), exitCode: 0, cancelled: false, truncated: false, timestamp: 7 },
	{ role: "bashExecution", command: "secret", output: chars(4000), exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true, timestamp: 7 },
	{ role: "compactionSummary", summary: chars(60), tokensBefore: 1, timestamp: 8 },
];

const base = (over: Partial<ContextInput> = {}): ContextInput => ({
	usage: undefined,
	window: 200000,
	compaction: { enabled: true, reserveTokens: 16384 },
	messages,
	entries: [],
	...over,
});

const byKey = (r: ReturnType<typeof buildContextBreakdown>) => Object.fromEntries(r.categories.map((c) => [c.key, c]));

test("unknown tokens: raw chars/4 estimates, tokens = sum, empty categories omitted, fixed order", () => {
	const r = buildContextBreakdown(base());
	assert.equal(r.estimated, true);
	assert.equal(r.window, 200000);
	assert.equal(r.percent, null);
	assert.equal(r.compactAt, 200000 - 16384);
	const c = byKey(r);
	assert.deepEqual(r.categories.map((x) => x.key), ["system", "tools", "user", "assistant", "thinking", "toolCalls", "toolResults", "injected", "summaries"]);
	assert.equal(c.system.tokens, 100 + 20 + 2 + 10); // preamble + tools section + appended prompt + skills; cwd removed
	assert.deepEqual(c.system.items.map((i) => i.label), ["preamble", "tools", "skills", "prompt"]);
	assert.deepEqual(c.tools.items.map((i) => i.label).sort(), ["bash", "read"]);
	assert.equal(c.user.tokens, 10 + 10); // user text + bash (ls + 38 chars); excluded bash not counted
	assert.equal(c.assistant.tokens, 10);
	assert.equal(c.thinking.tokens, 20);
	assert.deepEqual(c.toolCalls.items.map((i) => i.label), ["read"]);
	assert.equal(c.toolResults.tokens, 100 + 1200);
	assert.deepEqual(c.toolResults.items, [{ label: "read", tokens: 1300 }]);
	assert.deepEqual(c.injected.items, [{ label: "hermes-memory", tokens: 30 }]);
	assert.equal(c.summaries.tokens, 15);
	assert.deepEqual(c.user.items, []);
	assert.equal(r.tokens, r.categories.reduce((a, x) => a + x.tokens, 0));
});

test("known tokens: categories scaled to add up exactly", () => {
	const raw = buildContextBreakdown(base());
	const r = buildContextBreakdown(base({ usage: { tokens: 84200, contextWindow: 200000, percent: 42.1 } }));
	assert.equal(r.tokens, 84200);
	assert.equal(r.percent, 42.1);
	assert.equal(r.categories.reduce((a, x) => a + x.tokens, 0), 84200);
	const f = 84200 / raw.tokens;
	for (const c of r.categories) {
		const before = raw.categories.find((x) => x.key === c.key)!;
		assert.ok(Math.abs(c.tokens - before.tokens * f) < 1 + f, c.key);
		for (let i = 1; i < c.items.length; i++) assert.ok(c.items[i - 1].tokens >= c.items[i].tokens, "items sorted desc");
	}
});

test("no system message yet: falls back to the system prompt and active tools", () => {
	const r = buildContextBreakdown(
		base({
			messages: [{ role: "user", content: "hi there", timestamp: 1 }],
			fallbackSystemPrompt: chars(400),
			fallbackTools: [{ name: "bash", description: "run", parameters: { type: "object" } }],
		}),
	);
	const c = byKey(r);
	assert.deepEqual(c.system.items, [{ label: "system prompt", tokens: 100 }]);
	assert.deepEqual(c.tools.items.map((i) => i.label), ["bash"]);
	assert.equal(c.user.tokens, 2);
});

test("compaction off and unknown window → compactAt null; items capped at 30", () => {
	const many = Array.from({ length: 40 }, (_, i) => ({ role: "toolResult", toolCallId: `c${i}`, toolName: `t${i}`, content: [{ type: "text", text: chars(4 * (i + 1)) }], isError: false, timestamp: 1 }));
	const r = buildContextBreakdown(base({ messages: many, window: null, compaction: { enabled: false, reserveTokens: 1 } }));
	assert.equal(r.compactAt, null);
	assert.equal(r.window, null);
	const tr = byKey(r).toolResults;
	assert.equal(tr.items.length, 30);
	assert.equal(tr.items[0].label, "t39");
	assert.equal(r.categories.length, 1);
	const r2 = buildContextBreakdown(base({ usage: { tokens: 1000, contextWindow: 1000, percent: 100 }, compaction: { enabled: true, reserveTokens: 100 } }));
	assert.equal(r2.compactAt, 900);
});

test("empty session with known tokens reports no categories", () => {
	const r = buildContextBreakdown(base({ messages: [], usage: { tokens: null, contextWindow: 1000, percent: null } }));
	assert.equal(r.tokens, 0);
	assert.deepEqual(r.categories, []);
});

test("apportion rounds to integers that sum to the target", () => {
	assert.deepEqual(apportion([1.5, 1.5, 1], 4), [2, 1, 1]);
	assert.equal(apportion([0.3, 0.3, 0.4], 1).reduce((a, b) => a + b, 0), 1);
	assert.deepEqual(apportion([2, 3], 5), [2, 3]);
});

test("session totals sum assistant and usage entries over every entry", () => {
	const entries = [
		{ type: "message", message: { role: "user", content: "a" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "toolCall" }, { type: "toolCall" }, { type: "text" }], usage: usage(100, 10, 0.5) } },
		{ type: "message", message: { role: "toolResult", content: [], usage: usage(999, 999, 9) } },
		{ type: "usage", kind: "cache_warm", usage: usage(0, 0, 0.25) },
		{ type: "compaction", summary: "s" },
		{ type: "compaction", summary: "s" },
		{ type: "message", message: { role: "user", content: "b" } },
		{ type: "message", message: { role: "assistant", content: [], usage: usage(1, 2, 0.1) } },
	];
	assert.deepEqual(sessionTotals(entries), {
		userMessages: 2,
		assistantMessages: 2,
		toolCalls: 2,
		compactions: 2,
		input: 101,
		output: 12,
		cacheRead: 3,
		cacheWrite: 6,
		cost: 0.85,
	});
});
