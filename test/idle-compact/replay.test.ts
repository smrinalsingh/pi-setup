import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { acceptSummary, captureBody, replayBody } from "../../lib/idle-compact/replay.ts";

const model = { id: "fixture", api: "anthropic-messages" } as Model<"anthropic-messages">;
const usage = { input: 11, cacheRead: 80, cacheWrite: 9, cacheWrite1h: 9 };
const text = { type: "text", text: "summary" };
function result(overrides: Record<string, unknown> = {}) {
	return { stopReason: "stop", content: [text], usage, ...overrides } as AssistantMessage;
}

test("capture clones the real body and replay leaves all prefix fields and their markers intact", () => {
	const marker = { type: "ephemeral", ttl: "1h" };
	const body = {
		model: "fixture", stream: true, max_tokens: 64_000,
		thinking: { type: "enabled", budget_tokens: 4_000 }, output_config: { effort: "high" },
		tool_choice: { type: "auto" }, system: [{ type: "text", text: "fixture", cache_control: marker }],
		tools: [{ name: "fixture", input_schema: {}, cache_control: marker }],
		messages: [{ role: "user", content: [{ type: "text", text: "first", cache_control: marker }] }],
	};
	const captured = captureBody(body, model)!;
	assert.ok(typeof captured !== "string" && captured.messages !== body.messages);
	body.messages[0].content[0].text = "later mutation";
	const replay = replayBody(captured);
	assert.equal(replay.max_tokens, 12_000);
	assert.deepEqual({ ...replay, max_tokens: captured.max_tokens, messages: replay.messages.slice(0, -1) }, captured);
	assert.equal(captured.messages.length, 1);
	assert.equal(replay.messages.length, 2);
	const instruction = replay.messages[1] as { role: string; content: { text: string }[] };
	assert.equal(instruction.role, "user");
	assert.match(instruction.content[0].text, /Do not call any tool/);
	assert.match(instruction.content[0].text, /## Constraints & Preferences/);
	assert.equal(replayBody({ ...captured, max_tokens: 7_000 }).max_tokens, 7_000);
	assert.equal(replayBody({ ...captured, thinking: { type: "disabled" } }).max_tokens, 8_000);
});

test("threaded and provider-side tool bodies are not replayed", () => {
	const body = { model: model.id, stream: true, max_tokens: 1_024, messages: [{ role: "user", content: "fixture" }] };
	assert.equal(typeof captureBody(body, model), "object");
	assert.equal(captureBody({ ...body, betas: ["message-threads-2026-08-12"] }, model), "request shape not supported (threads)");
	assert.equal(captureBody({ ...body, tools: [{ type: "web_search_20250305" }] }, model), "request shape not supported (server tools)");
	assert.equal(captureBody({ ...body, mcp_servers: [{}] }, model), "request shape not supported (MCP servers)");
});

test("capture refuses fallbacks and forced or disabled tool choice", () => {
	const body = { model: model.id, stream: true, max_tokens: 1_024, messages: [{ role: "user", content: "fixture" }] };
	assert.equal(captureBody({ ...body, fallbacks: [] }, model), "request shape not supported (fallbacks)");
	for (const type of ["any", "none", "tool"]) {
		assert.equal(captureBody({ ...body, tool_choice: { type } }, model), "request shape not supported (tool_choice)");
	}
	assert.equal(typeof captureBody({ ...body, tool_choice: { type: "auto" } }, model), "object");
});

test("adaptive thinking gets 32k bounded by the original cap, with the instruction before the trailing effort marker", () => {
	const effort = { role: "system", content: [], output_config: { effort: "high" } };
	const original = { model: model.id, max_tokens: 40_000, thinking: { type: "adaptive" },
		messages: [effort, { role: "user", content: "fixture" }, effort] };
	const replayed = replayBody(original);
	assert.equal(replayed.max_tokens, 32_000);
	assert.equal(replayed.messages.at(-1), effort);
	assert.equal((replayed.messages.at(-2) as { role: string }).role, "user");
	assert.deepEqual(replayed.messages.slice(0, 2), original.messages.slice(0, 2));
	assert.equal(replayBody({ ...original, max_tokens: 10_000 }).max_tokens, 10_000);
	assert.equal(replayBody({ ...original, thinking: undefined }).max_tokens, 8_000);
});

test("acceptSummary joins text blocks, ignores thinking and keeps usage", () => {
	assert.deepEqual(acceptSummary(result({ content: [text, { type: "thinking" }, { type: "text", text: "more " }] }), 0.8),
		{ text: "summary\nmore", usage, cacheRatio: 0.8 });
});

for (const [stopReason, reason] of [["error", "provider error"], ["aborted", "provider cancelled the reply"],
	["length", "reply cut off at the output limit"], ["toolUse", "the model called a tool"]]) {
	test(`acceptSummary explains rejection of ${stopReason}`, () => assert.equal(acceptSummary(result({ stopReason }), 0.8), reason));
}

test("acceptSummary rejects empty, tool and unreadable usage replies", () => {
	assert.equal(acceptSummary(result({ content: [{ type: "text", text: "   " }] }), 0.8), "empty summary");
	assert.equal(acceptSummary(result({ content: [text, { type: "toolCall" }] }), 0.8), "the model called a tool");
	assert.equal(acceptSummary(result({ usage: undefined }), undefined), "summary cache usage could not be read");
});
