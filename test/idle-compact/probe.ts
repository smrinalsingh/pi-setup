import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const wireStops = new Set(["end_turn", "stop_sequence", "max_tokens", "model_context_window_exceeded", "tool_use", "pause_turn", "refusal"]);

export default function probe(pi: ExtensionAPI) {
	const file = process.env.IDLE_COMPACT_E2E_METRICS;
	const measure = !!process.env.IDLE_COMPACT_E2E_MODEL || !!process.env.IDLE_COMPACT_E2E_THINKING;
	const metric = (type: string, value = {}) => {
		if (file) appendFileSync(file, JSON.stringify({ type, ...value }) + "\n");
	};
	const fetch = globalThis.fetch;
	globalThis.fetch = (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.pathname !== "/v1/messages") return fetch(input, init);
		const request = ++requests;
		metric("request", { request });
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		signal?.addEventListener("abort", () => metric("abort", { request }), { once: true });
		const result = fetch(input, init);
		if (measure && request === 3) {
			const started = Date.now();
			try {
				const body = JSON.parse(String(init?.body));
				const last = body.messages.at(-1);
				metric("replay-shape", {
					thinking: ["adaptive", "disabled", "enabled"].includes(body.thinking?.type) ? body.thinking.type : body.thinking ? "other" : "absent",
					trailingEffort: last?.role === "system" && last.content?.length === 0 && !!last.output_config,
					toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
					maxTokens: Number.isSafeInteger(body.max_tokens) ? body.max_tokens : null,
				});
			} catch { metric("replay-shape-unavailable"); }
			// Consume only the usage/stop fields from a copy of the event stream; never emit text or payloads.
			void result.then(res => wireOutcome(res.clone(), started, fields => metric("replay-outcome", fields)))
				.catch(() => metric("replay-outcome", { stop: "transport error", readRatio: null, seconds: (Date.now() - started) / 1000 }));
		}
		return result;
	};
	let requests = 0;
	pi.on("session_start", (_event, c) => { metric("ready", { anthropic: c.model?.api === "anthropic-messages" }); });
	pi.on("session_shutdown", () => { globalThis.fetch = fetch; });
	pi.registerTool({
		name: "idle_fixture", label: "Idle fixture", description: "An inert tool for testing cache-prefix stability. Do not call.",
		parameters: Type.Object({ label: Type.String() }),
		async execute() { throw new Error("Idle-compaction fixture must not dispatch tools"); },
	});
	pi.on("tool_call", () => { metric("tool-call"); return { block: true, reason: "No tools in the idle-compaction fixture." }; });
	pi.on("before_agent_start", () => ({
		systemPrompt: "This is a synthetic project notebook. Be concise and never use tools.",
	}));
	if (!measure) pi.on("before_provider_request", ({ payload }) => ({ ...(payload as object), max_tokens: 480 }));
	pi.on("message_end", ({ message }) => {
		if (message.role !== "assistant") return;
		const { input, cacheRead, cacheWrite, cacheWrite1h } = message.usage;
		metric("turn", { input: input + cacheRead + cacheWrite, cacheRead, cacheWrite, cacheWrite1h, stop: message.stopReason });
	});
	pi.on("agent_settled", () => metric("settled"));
	pi.on("session_compact", ({ compactionEntry, fromExtension }) => {
		metric("compacted", { id: compactionEntry.id, fromExtension });
	});
	pi.on("session_compact_failed", ({ aborted, fromExtension }) => metric("compact-failed", { aborted, fromExtension }));
}

async function wireOutcome(res: Response, started: number, metric: (value: object) => void) {
	let stop = res.ok ? "no stop reason" : `HTTP ${res.status}`;
	let input = 0, read = 0, write = 0;
	if (res.ok && res.body) {
		const lines = createInterface({ input: Readable.fromWeb(res.body) });
		try {
			for await (const line of lines) {
				if (!line.startsWith("data: ")) continue;
				const event = JSON.parse(line.slice(6));
				const usage = event.type === "message_start" ? event.message?.usage : event.type === "message_delta" ? event.usage : undefined;
				if (usage) {
					input = usage.input_tokens ?? input;
					read = usage.cache_read_input_tokens ?? read;
					write = usage.cache_creation_input_tokens ?? write;
				}
				const reason = event.delta?.stop_reason;
				if (reason) stop = wireStops.has(reason) ? reason : "other";
				if (event.type === "error") stop = "provider stream error";
			}
		} catch { stop = "stream interrupted"; }
	} else await res.body?.cancel();
	const total = input + read + write;
	metric({ stop, readRatio: total > 0 ? Number((read / total).toFixed(4)) : null, seconds: (Date.now() - started) / 1000 });
}
