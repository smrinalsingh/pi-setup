/**
 * Web search + web fetch for pi, routed through CLIProxyAPI.
 *
 * No search backend of our own: each tool call makes a short, separate request to
 * the proxy that uses the provider's built-in server-side search tool:
 *   claude -> POST /v1/messages   tools: web_search_20250305 / web_fetch_20250910
 *   codex  -> POST /v1/responses  tools: web_search
 * The answer and its sources go back to whichever model is driving pi (any model,
 * including Venice/Ollama/Gemini), so every model gets web access.
 *
 * Order: provider "auto" tries config.order (default claude, then codex) and falls
 * back on error. web_fetch also falls back to a plain HTTP GET at the end.
 *
 * Enabled by <agentDir>/cliproxy.json (same as cliproxyapi.ts; env CLIPROXY_* overrides).
 * Optional config: <agentDir>/websearch.json
 *   { "order": ["claude","codex"], "claudeModel": "claude-sonnet-5-5",
 *     "codexModel": "gpt-5.6-terra", "codexEffort": "low", "timeoutMs": 120000 }
 * /websearch [auto|claude|codex] shows or sets the preferred provider for this session.
 */
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
// @ts-ignore plain ESM helper shared with bootstrap.mjs
import { readProxyConfig } from "../lib/setup.mjs";

type Provider = "claude" | "codex";
type Source = { title: string; url: string };
type Usage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};
type Outcome = { provider: Provider | "http"; model: string; answer: string; sources: Source[]; usage?: Usage };
type Details = {
	kind: "search" | "fetch";
	target: string;
	provider?: string;
	model?: string;
	sources: Source[];
	answer: string;
	ms: number;
	failures: string[];
};

const SYSTEM = [
	"You are the web research backend for a coding agent. Another AI reads your output, not a human.",
	"Always use your web tools. Never answer from memory alone.",
	"Return a dense, factual answer: exact versions, dates, numbers, names, commands, API details and short code snippets when relevant.",
	"Mark the claims that came from pages with [n] matching the sources. Say so plainly when results are thin, conflicting or out of date.",
	"Do NOT add your own Sources/References list; one is appended automatically. No preamble, no follow-up offers.",
].join(" ");

function readJson(file: string): any {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return {};
	}
}

function loadConfig(agent: string) {
	const { config: proxy, redact } = readProxyConfig(agent, { home: homedir() });
	if (!proxy) return undefined;
	const cfg = readJson(join(agent, "websearch.json"));
	const order: Provider[] = (Array.isArray(cfg.order) ? cfg.order : ["claude", "codex"]).filter((p: string) =>
		p === "claude" || p === "codex",
	);
	return {
		baseUrl: proxy.baseUrl as string,
		apiKey: proxy.apiKey as string,
		redact: redact as (text: string) => string,
		order: order.length ? order : (["claude", "codex"] as Provider[]),
		claudeModel: cfg.claudeModel ?? "claude-sonnet-5-5",
		codexModel: cfg.codexModel ?? "gpt-5.6-terra",
		codexEffort: cfg.codexEffort ?? "low",
		timeoutMs: Number(cfg.timeoutMs ?? 120_000),
	};
}
type Config = NonNullable<ReturnType<typeof loadConfig>>;

const cleanUrl = (u: string) => u.replace(/[?&]utm_source=openai$/, "");

function usageOf(input: number, output: number, cacheRead: number, cacheWrite: number): Usage {
	// Don't pass arbitrary strings from the proxy as token counts.
	const count = (n: number) => Number.isFinite(n) ? n : 0;
	input = count(input);
	output = count(output);
	cacheRead = count(cacheRead);
	cacheWrite = count(cacheWrite);
	// Subscription OAuth through the proxy: there's no per-token cost to report.
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

async function post(cfg: Config, path: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(cfg.timeoutMs);
	const res = await fetch(`${cfg.baseUrl}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`); // Redacted and truncated together in run().
	return JSON.parse(text);
}

// ---------- Claude (/v1/messages + server tools) ----------
async function viaClaude(cfg: Config, kind: "search" | "fetch", prompt: string, domains: string[] | undefined, signal?: AbortSignal): Promise<Outcome> {
	const tool =
		kind === "search"
			? { type: "web_search_20250305", name: "web_search", max_uses: 5, ...(domains?.length ? { allowed_domains: domains } : {}) }
			: { type: "web_fetch_20250910", name: "web_fetch", max_uses: 3, citations: { enabled: true }, max_content_tokens: 60000 };
	const headers: Record<string, string> = { "x-api-key": cfg.apiKey, "anthropic-version": "2023-06-01" };
	if (kind === "fetch") headers["anthropic-beta"] = "web-fetch-2025-09-10";

	const messages: any[] = [{ role: "user", content: prompt }];
	const content: any[] = [];
	const u = { in: 0, out: 0, cr: 0, cw: 0 };
	let model = cfg.claudeModel;
	// pause_turn means the server-tool loop hit its turn limit: send the partial turn back to continue it.
	for (let round = 0; round < 3; round++) {
		const d = await post(cfg, "/v1/messages", headers, { model: cfg.claudeModel, max_tokens: 4096, system: SYSTEM, tools: [tool], messages }, signal);
		model = d.model ?? model;
		u.in += d.usage?.input_tokens ?? 0;
		u.out += d.usage?.output_tokens ?? 0;
		u.cr += d.usage?.cache_read_input_tokens ?? 0;
		u.cw += d.usage?.cache_creation_input_tokens ?? 0;
		content.push(...(d.content ?? []));
		if (d.stop_reason !== "pause_turn") break;
		messages.push({ role: "assistant", content: d.content });
	}

	const sources: Source[] = [];
	const idx = (url: string, title?: string) => {
		const clean = cleanUrl(url);
		let i = sources.findIndex((s) => s.url === clean);
		if (i < 0) i = sources.push({ url: clean, title: title || clean }) - 1;
		return i + 1;
	};
	let answer = "";
	const errors: string[] = [];
	for (const c of content) {
		if (c.type === "text") {
			const nums = [...new Set((c.citations ?? []).filter((x: any) => x.url).map((x: any) => idx(x.url, x.title)))];
			answer += c.text + (nums.length ? ` [${nums.join("][")}]` : "");
		} else if (c.type === "web_search_tool_result" || c.type === "web_fetch_tool_result") {
			const r = c.content;
			if (r?.type?.endsWith("_error")) errors.push(r.error_code ?? r.type);
			else if (r?.type === "web_fetch_result" && r.url) idx(r.url, r.content?.title);
			// Results that weren't cited are listed after the cited ones.
			else if (Array.isArray(r)) for (const s of r) if (s.url) idx(s.url, s.title);
		}
	}
	answer = answer.trim();
	if (!answer) throw new Error(`claude returned no answer${errors.length ? ` (${errors.join(", ")})` : ""}`);
	return { provider: "claude", model, answer, sources, usage: usageOf(u.in, u.out, u.cr, u.cw) };
}

// ---------- Codex (/v1/responses + web_search) ----------
async function viaCodex(cfg: Config, prompt: string, domains: string[] | undefined, signal?: AbortSignal): Promise<Outcome> {
	const tool: any = { type: "web_search" };
	if (domains?.length) tool.filters = { allowed_domains: domains };
	const d = await post(
		cfg,
		"/v1/responses",
		{ Authorization: `Bearer ${cfg.apiKey}` },
		{ model: cfg.codexModel, instructions: SYSTEM, input: prompt, tools: [tool], reasoning: { effort: cfg.codexEffort }, stream: false },
		signal,
	);
	const sources: Source[] = [];
	let answer = "";
	for (const o of d.output ?? []) {
		if (o.type !== "message") continue;
		for (const part of o.content ?? []) {
			if (part.type !== "output_text") continue;
			answer += part.text;
			for (const a of part.annotations ?? []) {
				if (a.type === "url_citation" && a.url && !sources.some((s) => s.url === cleanUrl(a.url)))
					sources.push({ url: cleanUrl(a.url), title: a.title || a.url });
			}
		}
	}
	answer = answer.replace(/\?utm_source=openai/g, "").trim();
	if (!answer) throw new Error(`codex returned no answer (status ${d.status ?? "?"})`);
	const cached = d.usage?.input_tokens_details?.cached_tokens ?? 0;
	return {
		provider: "codex",
		model: d.model ?? cfg.codexModel,
		answer,
		sources,
		usage: usageOf((d.usage?.input_tokens ?? 0) - cached, d.usage?.output_tokens ?? 0, cached, 0),
	};
}

// ---------- plain HTTP fallback for web_fetch ----------
async function viaHttp(url: string, signal?: AbortSignal): Promise<Outcome> {
	const timeout = AbortSignal.timeout(30_000);
	const res = await fetch(url, {
		headers: { "user-agent": "Mozilla/5.0 (pi web_fetch)", accept: "text/html,text/plain,application/json,*/*" },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		redirect: "follow",
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	let body = await res.text();
	const title = body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
	if (/html/i.test(res.headers.get("content-type") ?? "")) {
		body = body
			.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, "")
			.replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|pre|section|article)>/gi, "\n")
			.replace(/<[^>]+>/g, "")
			.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
			.replace(/[ \t]+/g, " ")
			.replace(/\n\s*\n+/g, "\n\n");
	}
	body = body.trim();
	const max = 40_000;
	if (body.length > max) body = body.slice(0, max) + `\n\n[truncated: ${body.length - max} more chars]`;
	return { provider: "http", model: "direct GET (raw page text, no summary)", answer: body, sources: [{ url: res.url, title: title || res.url }] };
}

function format(o: Outcome) {
	const src = o.sources.length ? "\n\nSources:\n" + o.sources.map((s, i) => `[${i + 1}] ${s.title} — ${s.url}`).join("\n") : "";
	return `${o.answer}${src}\n\n(via ${o.provider}: ${o.model})`;
}

export default function (pi: ExtensionAPI) {
	const agent = getAgentDir();
	if (!readProxyConfig(agent, { home: homedir() }).config) return;
	const disabled = () => `CLIProxy requires apiKey and baseUrl in ${join(agent, "cliproxy.json")}`;
	let preferred: "auto" | Provider = "auto";

	async function run(
		kind: "search" | "fetch",
		target: string,
		prompt: string,
		requested: string | undefined,
		domains: string[] | undefined,
		signal: AbortSignal | undefined,
		onUpdate: ((r: any) => void) | undefined,
	) {
		const cfg = loadConfig(agent);
		if (!cfg) throw new Error(disabled());
		const choice = requested && requested !== "auto" ? (requested as Provider) : preferred;
		const chain: (Provider | "http")[] = choice === "auto" ? [...cfg.order] : [choice, ...cfg.order.filter((p) => p !== choice)];
		if (kind === "fetch") chain.push("http");

		const started = Date.now();
		const failures: string[] = [];
		const details = (o?: Outcome): Details => ({
			kind,
			target: cfg.redact(target),
			provider: o?.provider,
			model: o?.model,
			sources: o?.sources ?? [],
			answer: o?.answer ?? "",
			ms: Date.now() - started,
			failures,
		});
		for (const p of chain) {
			if (signal?.aborted) throw new Error("Cancelled");
			onUpdate?.({ content: [{ type: "text", text: `${kind === "search" ? "Searching" : "Fetching"} via ${p}…` }], details: { ...details(), provider: p } });
			try {
				const outcome =
					p === "claude"
						? await viaClaude(cfg, kind, prompt, domains, signal)
						: p === "codex"
							? await viaCodex(cfg, prompt, domains, signal)
							: await viaHttp(target, signal);
				const o = {
					...outcome,
					model: cfg.redact(String(outcome.model)),
					answer: cfg.redact(outcome.answer),
					sources: outcome.sources.map(({ url, title }) => ({ url: cfg.redact(url), title: cfg.redact(String(title)) })),
				};
				const text = (failures.length ? `(fell back after: ${failures.join("; ")})\n\n` : "") + format(o);
				return { content: [{ type: "text" as const, text }], details: details(o), ...(o.usage ? { usage: o.usage } : {}) };
			} catch (e: any) {
				if (signal?.aborted) throw new Error("Cancelled");
				failures.push(`${p}: ${cfg.redact(String(e?.message ?? e)).slice(0, 200)}`);
			}
		}
		throw new Error(`All web ${kind} backends failed:\n${failures.join("\n")}`);
	}

	const providerParam = Type.Optional(
		StringEnum(["auto", "claude", "codex"] as const, {
			description: "Backend. 'auto' (default) tries Claude then Codex. Pick one only to cross-check or when one is failing.",
		}),
	);

	const renderCall = (label: string, arg: string) => (args: any, theme: any, context: any) => {
		const t = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
		let s = theme.fg("toolTitle", theme.bold(`${label} `)) + theme.fg("accent", String(args?.[arg] ?? ""));
		if (args?.provider && args.provider !== "auto") s += theme.fg("dim", ` (${args.provider})`);
		if (args?.allowed_domains?.length) s += theme.fg("dim", ` [${args.allowed_domains.join(", ")}]`);
		t.setText(s);
		return t;
	};

	const renderResult = (result: any, opts: any, theme: any) => {
		const d = result.details as Details | undefined;
		if (opts.isPartial) return new Text(theme.fg("warning", result.content?.[0]?.text ?? "Working…"), 0, 0);
		if (!d?.answer) return new Text(theme.fg("error", result.content?.[0]?.text ?? "failed"), 0, 0);
		let s =
			theme.fg("success", "✓ ") +
			theme.fg("muted", `${d.sources.length} source${d.sources.length === 1 ? "" : "s"} · ${d.provider}/${d.model} · ${(d.ms / 1000).toFixed(1)}s`);
		if (d.failures.length) s += theme.fg("warning", ` · fallback (${d.failures.map((f) => f.split(":")[0]).join(", ")} failed)`);
		if (opts.expanded) {
			s += "\n\n" + d.answer;
			if (d.sources.length) s += "\n\n" + d.sources.map((x, i) => theme.fg("dim", `[${i + 1}] ${x.title} — `) + theme.fg("accent", x.url)).join("\n");
		} else {
			const first = d.answer.split("\n").find((l) => l.trim()) ?? "";
			s += "\n" + theme.fg("dim", first.length > 160 ? first.slice(0, 157) + "…" : first);
		}
		return new Text(s, 0, 0);
	};

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the live web and get back a sourced answer, written by a search-capable model (Claude or Codex built-in web search through CLIProxy). Ask a specific, self-contained question: include versions, error strings, dates or other context, because the search model can't see this conversation.",
		promptSnippet: "web_search: search the live web (current docs, versions, errors, news) and return a cited answer",
		promptGuidelines: [
			"Use web_search for anything that may have changed since training or that you can't verify locally: library or API docs, latest versions, release notes, error messages, CVEs, news, prices. Write each query as a full standalone question.",
			"Use web_fetch when you already have a URL, such as docs pages, GitHub issues, READMEs or changelogs, and need its contents.",
			"Cite the URLs that web_search or web_fetch returned when you rely on them in your answer.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "Self-contained question or search query" }),
			allowed_domains: Type.Optional(Type.Array(Type.String(), { description: "Restrict results to these domains, e.g. ['docs.python.org']" })),
			provider: providerParam,
		}),
		async execute(_id, params, signal, onUpdate) {
			const prompt = `Search the web and answer:\n\n${params.query}`;
			return run("search", params.query, prompt, params.provider, params.allowed_domains, signal, onUpdate);
		},
		renderCall: renderCall("web_search", "query"),
		renderResult,
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch a URL and get its content back. Pass a prompt to say what to pull out (e.g. 'the full install steps verbatim'); with no prompt it returns a detailed extraction of the page. Falls back to raw page text through a direct GET.",
		promptSnippet: "web_fetch: read a specific URL (docs, issue, README) and extract what you need",
		parameters: Type.Object({
			url: Type.String({ description: "Absolute http(s) URL" }),
			prompt: Type.Optional(Type.String({ description: "What to extract or answer from the page" })),
			provider: providerParam,
		}),
		async execute(_id, params, signal, onUpdate) {
			if (!/^https?:\/\//i.test(params.url)) throw new Error("url must start with http:// or https://");
			const ask =
				params.prompt ??
				"Give a thorough extraction of the page's main content. Keep code blocks, commands, config keys, versions and tables verbatim. Drop navigation and boilerplate.";
			const prompt = `Fetch ${params.url} (open this exact URL with your web tool) and respond to:\n\n${ask}`;
			return run("fetch", params.url, prompt, params.provider, undefined, signal, onUpdate);
		},
		renderCall: renderCall("web_fetch", "url"),
		renderResult,
	});

	pi.registerCommand("websearch", {
		description: "Show or set the web_search/web_fetch backend: /websearch [auto|claude|codex]",
		handler: async (args, ctx) => {
			const a = String(args ?? "").trim().toLowerCase();
			if (a === "auto" || a === "claude" || a === "codex") preferred = a;
			else if (a) return ctx.ui.notify(`Unknown backend '${a}'. Use auto, claude or codex.`, "warning");
			const cfg = loadConfig(agent);
			if (!cfg) return ctx.ui.notify(disabled(), "warning");
			ctx.ui.notify(
				cfg.redact(`web search backend: ${preferred} (order ${cfg.order.join(" → ")}) · claude=${cfg.claudeModel} · codex=${cfg.codexModel}/${cfg.codexEffort} · ${cfg.baseUrl}`),
				"info",
			);
		},
	});
}
