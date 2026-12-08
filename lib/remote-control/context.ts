// Context breakdown for the `get_context` command (DESIGN.md §8.6), computed from plain data. No pi imports.
import { contentText, countImages } from "./items.ts";

type Any = any;

export const IMAGE_TOKENS = 1200;
export const MAX_CATEGORY_ITEMS = 30;

const CATEGORIES = [
	["system", "System prompt"],
	["tools", "Tool definitions"],
	["user", "Your messages"],
	["assistant", "Assistant text"],
	["thinking", "Thinking"],
	["toolCalls", "Tool calls"],
	["toolResults", "Tool results"],
	["injected", "Injected context"],
	["summaries", "Summaries"],
] as const;

type Key = (typeof CATEGORIES)[number][0];

export type ToolDecl = { name: string; description?: string; parameters?: unknown };

export type ContextInput = {
	/** `ctx.getContextUsage()` */
	usage?: { tokens: number | null; contextWindow: number; percent: number | null };
	/** Fallback window when usage is unavailable (ctx.model.contextWindow). */
	window?: number | null;
	compaction: { enabled: boolean; reserveTokens: number };
	/** `buildSessionProjection().messages`: what the model sees, including system messages. */
	messages: Any[];
	/** Used only when the messages hold no system message yet. */
	fallbackSystemPrompt?: string;
	fallbackTools?: ToolDecl[];
	/** `getEntries()`, for session totals. */
	entries: Any[];
};

const est = (chars: number) => chars / 4;
const json = (v: unknown) => {
	try {
		return JSON.stringify(v) ?? "";
	} catch {
		return "";
	}
};
const toolDeclChars = (t: ToolDecl) => json({ name: t.name, description: t.description ?? "", parameters: t.parameters ?? {} }).length;

class Tally {
	totals = new Map<Key, number>();
	items = new Map<Key, Map<string, number>>();

	add(key: Key, value: number, label?: string): void {
		if (!(value > 0)) return;
		this.totals.set(key, (this.totals.get(key) ?? 0) + value);
		if (label === undefined) return;
		let m = this.items.get(key);
		if (!m) this.items.set(key, (m = new Map()));
		m.set(label, (m.get(label) ?? 0) + value);
	}
}

/** Replays system messages like pi-ai's getCurrentSystemMessage: content appends, sections patch by name, tools by name. */
function replaySystem(messages: Any[]): { prompt: string[]; sections: Map<string, string>; tools: Map<string, ToolDecl> } | undefined {
	let seen = false;
	const prompt: string[] = [];
	const sections = new Map<string, string>();
	const tools = new Map<string, ToolDecl>();
	for (const m of messages) {
		if (m?.role !== "system") continue;
		seen = true;
		const text = contentText(m.content);
		if (text) prompt.push(text);
		for (const [name, value] of Object.entries(m.sections ?? {})) {
			if (value === null) sections.delete(name);
			else sections.set(name, String(value));
		}
		for (const t of m.toolsRemoved ?? []) tools.delete(t?.name);
		for (const t of m.toolsAdded ?? []) if (t?.name) tools.set(t.name, t);
	}
	return seen ? { prompt, sections, tools } : undefined;
}

function tallyMessage(t: Tally, m: Any): void {
	switch (m?.role) {
		case "user":
			t.add("user", est(contentText(m.content).length) + countImages(m.content) * IMAGE_TOKENS);
			break;
		case "bashExecution":
			if (!m.excludeFromContext) t.add("user", est(String(m.command ?? "").length + String(m.output ?? "").length));
			break;
		case "assistant":
			for (const b of Array.isArray(m.content) ? m.content : []) {
				if (b?.type === "text") t.add("assistant", est(String(b.text ?? "").length));
				else if (b?.type === "thinking") t.add("thinking", est(String(b.thinking ?? "").length));
				else if (b?.type === "toolCall") t.add("toolCalls", est(String(b.name ?? "").length + json(b.arguments ?? {}).length), String(b.name ?? "?"));
			}
			break;
		case "toolResult":
			t.add("toolResults", est(contentText(m.content).length) + countImages(m.content) * IMAGE_TOKENS, String(m.toolName ?? "?"));
			break;
		case "custom":
			t.add("injected", est(contentText(m.content).length) + countImages(m.content) * IMAGE_TOKENS, String(m.customType ?? "custom"));
			break;
		case "compactionSummary":
		case "branchSummary":
			t.add("summaries", est(String(m.summary ?? "").length));
			break;
	}
}

/** Rounds `values` to integers that sum to `target` (largest remainder). */
export function apportion(values: number[], target: number): number[] {
	const floors = values.map((v) => Math.floor(v));
	let rest = target - floors.reduce((a, b) => a + b, 0);
	const order = values.map((v, i) => [v - Math.floor(v), i] as const).sort((a, b) => b[0] - a[0]);
	for (const [, i] of order) {
		if (rest <= 0) break;
		floors[i]++;
		rest--;
	}
	return floors;
}

export function sessionTotals(entries: Any[]) {
	const s = { userMessages: 0, assistantMessages: 0, toolCalls: 0, compactions: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	const addUsage = (u: Any) => {
		if (!u) return;
		s.input += u.input ?? 0;
		s.output += u.output ?? 0;
		s.cacheRead += u.cacheRead ?? 0;
		s.cacheWrite += u.cacheWrite ?? 0;
		s.cost += u.cost?.total ?? 0;
	};
	for (const e of entries ?? []) {
		if (e?.type === "message") {
			const m = e.message;
			if (m?.role === "user") s.userMessages++;
			else if (m?.role === "assistant") {
				s.assistantMessages++;
				s.toolCalls += (Array.isArray(m.content) ? m.content : []).filter((b: Any) => b?.type === "toolCall").length;
				addUsage(m.usage);
			}
		} else if (e?.type === "usage") addUsage(e.usage);
		else if (e?.type === "compaction") s.compactions++;
	}
	s.cost = Math.round(s.cost * 1e6) / 1e6;
	return s;
}

export function buildContextBreakdown(input: ContextInput) {
	const t = new Tally();
	const sys = replaySystem(input.messages ?? []);
	if (sys) {
		for (const text of sys.prompt) t.add("system", est(text.length), "prompt");
		for (const [name, text] of sys.sections) t.add("system", est(text.length), name);
		for (const tool of sys.tools.values()) t.add("tools", est(toolDeclChars(tool)), tool.name);
	} else {
		if (input.fallbackSystemPrompt) t.add("system", est(input.fallbackSystemPrompt.length), "system prompt");
		for (const tool of input.fallbackTools ?? []) t.add("tools", est(toolDeclChars(tool)), tool.name);
	}
	for (const m of input.messages ?? []) tallyMessage(t, m);

	const keys = CATEGORIES.map(([k]) => k);
	const raw = keys.map((k) => t.totals.get(k) ?? 0);
	const sum = raw.reduce((a, b) => a + b, 0);
	const known = input.usage?.tokens ?? null;
	const factor = known !== null && sum > 0 ? known / sum : 1;
	const rounded = known !== null && sum > 0 ? apportion(raw.map((v) => v * factor), known) : raw.map((v) => Math.round(v));
	const tokens = known !== null ? known : rounded.reduce((a, b) => a + b, 0);

	const categories = CATEGORIES.map(([key, label], i) => {
		const items = [...(t.items.get(key) ?? new Map<string, number>())]
			.map(([l, v]) => ({ label: l, tokens: Math.round(v * factor) }))
			.filter((it) => it.tokens > 0)
			.sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label))
			.slice(0, MAX_CATEGORY_ITEMS);
		return { key, label, tokens: rounded[i], items };
	}).filter((c) => c.tokens > 0);

	const window = input.usage?.contextWindow ?? input.window ?? null;
	return {
		tokens,
		window,
		percent: input.usage?.percent ?? null,
		estimated: true,
		compactAt: input.compaction.enabled && window !== null ? window - input.compaction.reserveTokens : null,
		categories,
		session: sessionTotals(input.entries),
	};
}
