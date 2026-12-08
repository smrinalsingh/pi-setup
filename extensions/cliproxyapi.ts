/**
 * CLIProxyAPI provider for pi.
 *
 * Model list is discovered live from GET /v1/models on every pi start, so any
 * provider/model added to CLIProxyAPI (new OAuth account, new openai-compat
 * entry, etc.) appears automatically. `/cliproxy-refresh` re-fetches without
 * restarting pi.
 *
 * Each model is routed to the proxy's native endpoint for its upstream:
 *   owned_by anthropic -> anthropic-messages  (/v1/messages)
 *   owned_by openai    -> openai-responses    (/v1/responses)
 *   everything else    -> openai-completions  (/v1/chat/completions)
 *
 * Enabled by baseUrl and apiKey in <agentDir>/cliproxy.json (or, for a pi started with another agent
 * directory that has none, the default ~/.pi/agent/cliproxy.json, read in place).
 * CLIPROXY_BASE_URL / CLIPROXY_API_KEY can override the configured values.
 * If the proxy is unreachable at startup, the last fetched list is used from
 * <agentDir>/cliproxy-models-cache.json.
 *
 * Per-model overrides (context, max tokens, reasoning, vision, thinking levels, cost) for models pi has no
 * built-in metadata for, as {"models": {"<id>": {...}}}:
 *   1. <package>/data/cliproxy-model-meta.json  (synced via the pi-setup repo; edit this one)
 *   2. <agentDir>/cliproxy-model-meta.json    (optional machine-local overrides, merged on top)
 * The Venice entries are generated from Venice's /api/v1/models spec.
 */
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getModels, getProviders } from "@earendil-works/pi-ai";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
// @ts-ignore plain ESM helper shared with bootstrap.mjs
import { readProxyConfig } from "../lib/setup.mjs";

const PROVIDER = "cliproxy";
type ProxyConfig = { baseUrl: string; apiKey: string };
const PACKAGE_META_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "cliproxy-model-meta.json");

function readMeta(file: string): Record<string, any> {
	try {
		return JSON.parse(readFileSync(file, "utf8")).models ?? {};
	} catch {
		return {};
	}
}

function loadMeta(agent: string): Record<string, any> {
	const merged = readMeta(PACKAGE_META_FILE);
	for (const [id, m] of Object.entries(readMeta(join(agent, "cliproxy-model-meta.json")))) merged[id] = { ...merged[id], ...m };
	return merged;
}

// Models that can't drive a chat/coding session.
const SKIP = [/^gpt-image/i, /-image(-|$)/i, /embedding/i, /^codex-auto-review$/i, /tts|whisper|transcribe/i];

type RemoteModel = { id: string; owned_by?: string };

async function fetchRemote(baseUrl: string, apiKey: string): Promise<RemoteModel[]> {
	const res = await fetch(`${baseUrl}/v1/models`, {
		headers: { Authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(5000),
	});
	if (!res.ok) throw new Error(`GET /v1/models -> HTTP ${res.status}`);
	const body = (await res.json()) as { data?: RemoteModel[] };
	return body.data ?? [];
}

// Index of pi's built-in model metadata (all provider variants per id), used to fill
// context/max tokens/reasoning/input/thinkingLevelMap.
function builtinIndex() {
	const idx = new Map<string, any[]>();
	for (const p of getProviders()) {
		for (const m of getModels(p as any) as any[]) {
			const list = idx.get(m.id) ?? [];
			list.push({ ...m, provider: m.provider ?? p });
			idx.set(m.id, list);
		}
	}
	return idx;
}

// Prefer the native provider's entry (anthropic/openai), then any entry with the same api.
function pickKnown(list: any[] | undefined, owner: string, api: string) {
	if (!list?.length) return undefined;
	return (
		list.find((m) => m.provider === owner && m.api === api) ??
		list.find((m) => m.api === api) ??
		list[0]
	);
}

function toModel(r: RemoteModel, baseUrl: string, known: Map<string, any>, meta: Record<string, any>) {
	const owner = (r.owned_by ?? "").toLowerCase();
	const id = r.id;

	let api: string;
	let url: string;
	if (owner === "anthropic") {
		api = "anthropic-messages";
		url = baseUrl;
	} else if (owner === "openai") {
		api = "openai-responses";
		url = `${baseUrl}/v1`;
	} else {
		api = "openai-completions";
		url = `${baseUrl}/v1`;
	}

	const k = pickKnown(known.get(id) ?? known.get(id.replace(/-\d{8}$/, "")), owner, api);

	const isClaude = /claude/i.test(id);
	const isGpt = /^gpt-[5-9]|codex|^o[1-9]/i.test(id);
	const reasoning = k?.reasoning ?? (isClaude || isGpt || /thinking|gemini-[3-9]|deepseek|kimi|glm|minimax|gpt-oss|nemotron/i.test(id));
	const input = k?.input ?? (isClaude || isGpt || /gemini|gemma|kimi-k3/i.test(id) ? ["text", "image"] : ["text"]);
	const contextWindow = k?.contextWindow ?? (isClaude ? 200000 : isGpt ? 400000 : /gemini/i.test(id) ? 1000000 : 128000);
	const maxTokens = k?.maxTokens ?? (isClaude ? 64000 : isGpt ? 128000 : 32000);

	const model: any = {
		id,
		name: `${k?.name ?? id} [${owner || "proxy"}]`,
		api,
		baseUrl: url,
		reasoning,
		input,
		// List price from pi's catalog where it knows the model, so usage shows what the tokens would cost even
		// though the proxy is subscription-backed (the API returns tokens, not money). Unknown models: 0.
		cost: k?.cost ? { ...k.cost } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
	};
	// Thinking levels: without this, pi only offers up to "high" (no xhigh/max).
	// Map values are provider-specific, so only reuse them when the wire api matches.
	if (reasoning && k?.thinkingLevelMap && k.api === api) model.thinkingLevelMap = k.thinkingLevelMap;
	// Explicit per-model metadata wins over built-ins and heuristics.
	const m = meta[id];
	if (m) {
		for (const key of ["contextWindow", "maxTokens", "reasoning", "input", "cost", "thinkingLevelMap"]) if (m[key] !== undefined) model[key] = m[key];
		if (m.name) model.name = `${m.name}${m.deprecated?.date ? ` (deprecated ${String(m.deprecated.date).slice(0, 10)})` : ""}`;
		if (!model.reasoning) delete model.thinkingLevelMap;
	}
	if (api === "openai-completions") {
		model.compat = { supportsStore: false, supportsDeveloperRole: false, maxTokensField: "max_tokens" };
	}
	return model;
}

async function discover(agent: string, { baseUrl, apiKey }: ProxyConfig, redact: (text: string) => string) {
	const cache = join(agent, "cliproxy-models-cache.json");
	let remote: RemoteModel[] = [];
	let source = "live";
	try {
		remote = await fetchRemote(baseUrl, apiKey);
		writeFileSync(cache, JSON.stringify({ fetchedAt: new Date().toISOString(), data: remote }, null, 2));
	} catch (err) {
		source = `cache (${redact(String((err as Error)?.message ?? err))})`;
		if (existsSync(cache)) {
			try {
				remote = JSON.parse(readFileSync(cache, "utf8")).data ?? [];
			} catch {}
		}
	}
	const known = builtinIndex();
	const meta = loadMeta(agent);
	const models = remote
		.filter((r) => r?.id && !SKIP.some((re) => re.test(r.id)))
		.sort((a, b) => (a.owned_by ?? "").localeCompare(b.owned_by ?? "") || a.id.localeCompare(b.id))
		.map((r) => toModel(r, baseUrl, known, meta));
	return { models, source, baseUrl, apiKey };
}

function register(pi: ExtensionAPI, d: Awaited<ReturnType<typeof discover>>) {
	if (d.models.length === 0) return false;
	pi.registerProvider(PROVIDER, {
		name: "CLIProxyAPI",
		baseUrl: `${d.baseUrl}/v1`,
		apiKey: d.apiKey,
		api: "openai-completions",
		models: d.models,
	} as any);
	return true;
}

export default async function (pi: ExtensionAPI) {
	const agent = getAgentDir();
	const { config, issue, redact } = readProxyConfig(agent, { home: homedir() });
	if (!config) {
		if (issue) pi.on("session_start", (_event, ctx) => ctx.ui.notify(issue, "warning"));
		return;
	}
	const initial = await discover(agent, config, redact);
	const ok = register(pi, initial);

	pi.on("session_start", async (_event, ctx) => {
		if (!ok) ctx.ui.notify(`cliproxy: no models registered (${initial.source})`, "warning");
		else if (initial.source !== "live") ctx.ui.notify(`cliproxy: proxy unreachable, using cached model list`, "warning");
	});

	pi.registerCommand("cliproxy-refresh", {
		description: "Re-fetch the model list from CLIProxyAPI",
		handler: async (_args, ctx) => {
			const { config, issue, redact } = readProxyConfig(agent, { home: homedir() });
			if (!config) return ctx.ui.notify(issue ?? `CLIProxy is not configured in ${join(agent, "cliproxy.json")}`, "error");
			const d = await discover(agent, config, redact);
			if (register(pi, d)) ctx.ui.notify(`cliproxy: ${d.models.length} models (${d.source})`, d.source === "live" ? "info" : "warning");
			else ctx.ui.notify(`cliproxy: refresh failed (${d.source})`, "error");
		},
	});
}
