import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const CACHE_MISS_NOTICE = "Idle compaction is off for this session: the summary request did not read the prompt cache.";

const SUMMARY_INSTRUCTION = `Create a concise structured checkpoint of the conversation above for the next assistant. Do not call any tool. Summarize the conversation through the most recent user message, merging any previous compaction summary. Recent messages may also be kept verbatim, so focus on durable facts and do not repeat large content. Preserve exact file paths, function names and error messages. Use this format:

## Goal

## Constraints & Preferences

## Progress
### Done
### In Progress
### Blocked

## Key Decisions

## Next Steps

## Critical Context`;

export type AnthropicBody = Record<string, unknown> & { model: string; max_tokens: number; messages: unknown[] };
const record = (value: unknown): Record<string, unknown> | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

export function captureBody(payload: unknown, model: Model<Api> | undefined): AnthropicBody | string {
	const body = record(payload);
	if (model?.api !== "anthropic-messages") return "model does not use Anthropic Messages";
	if (!body || body.model !== model.id || body.stream !== true || !count(body.max_tokens) || !body.max_tokens ||
		!Array.isArray(body.messages) || !body.messages.length) return "request shape not supported";
	if (body.fallbacks !== undefined) return "request shape not supported (fallbacks)";
	if (body.tool_choice !== undefined && record(body.tool_choice)?.type !== "auto" && body.tool_choice !== "auto")
		return "request shape not supported (tool_choice)";
	if (body.thread !== undefined || (Array.isArray(body.betas) && body.betas.some(beta =>
		typeof beta === "string" && beta.startsWith("message-threads-")))) return "request shape not supported (threads)";
	if (body.mcp_servers !== undefined && (!Array.isArray(body.mcp_servers) || body.mcp_servers.length > 0))
		return "request shape not supported (MCP servers)";
	// Declared client tools are inert in the detached registry call. Server-side tools are not.
	if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(value => {
		const tool = record(value);
		return !tool || (tool.type !== undefined && tool.type !== "custom") || !record(tool.input_schema);
	}))) return "request shape not supported (server tools)";
	return structuredClone(body) as AnthropicBody;
}

export function replayBody(body: AnthropicBody): AnthropicBody {
	const thinking = record(body.thinking);
	const cap = thinking?.type === "disabled" ? 8_000 : count(thinking?.budget_tokens) ? thinking.budget_tokens + 8_000 :
		thinking?.type === "adaptive" ? 32_000 : 8_000;
	const last = record(body.messages.at(-1));
	const effort = last?.role === "system" && Array.isArray(last.content) && last.content.length === 0 && !!record(last.output_config);
	const messages = [...body.messages];
	messages.splice(effort ? messages.length - 1 : messages.length, 0, { role: "user", content: [{ type: "text", text: SUMMARY_INSTRUCTION }] });
	return { ...body, max_tokens: Math.min(body.max_tokens, cap), messages };
}

export function summarize(
	registry: ExtensionContext["modelRegistry"], model: Model<Api>, sessionId: string, signal: AbortSignal,
	onPayload: (actualModel: Model<Api>) => AnthropicBody,
): Promise<AssistantMessage> {
	// The adapter builds transport/auth around a minimal context; replace its generated payload.
	return registry.streamSimple(model, { messages: [{ role: "user", timestamp: Date.now(), content: SUMMARY_INSTRUCTION }] }, {
		sessionId, signal, disableContinuation: true, maxRetries: 0,
		onPayload: (_generated, actualModel) => onPayload(actualModel),
	}).result();
}

export function inputTokens(usage: Usage | undefined): number | undefined {
	if (!usage || !count(usage.input) || !count(usage.cacheRead) || !count(usage.cacheWrite)) return;
	const total = usage.input + usage.cacheRead + usage.cacheWrite;
	if (count(total) && total > 0) return total;
}

export function providerError(error: unknown): string {
	const status = record(error)?.status;
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	const code = typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600 ? status :
		/^(?:Error:\s*)?(?:HTTP\s+)?([45]\d\d)(?:\s|:|$)/i.exec(message)?.[1];
	return code ? `provider error ${code}` : "provider error";
}

export type Summary = { text: string; usage: Usage; cacheRatio: number };
export function acceptSummary(reply: AssistantMessage, cacheRatio: number | undefined): Summary | string {
	if (reply.stopReason === "length") return "reply cut off at the output limit";
	if (reply.stopReason === "toolUse" || reply.content.some(block => block.type === "toolCall")) return "the model called a tool";
	if (reply.stopReason === "error") return providerError(reply.errorMessage);
	if (reply.stopReason !== "stop") return "provider cancelled the reply";
	const text = reply.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim();
	if (!text) return "empty summary";
	if (cacheRatio === undefined) return "summary cache usage could not be read";
	return { text, usage: reply.usage, cacheRatio };
}
