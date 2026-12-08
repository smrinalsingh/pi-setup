import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

export const CONFIG_FILE = "idle-compact.json";
const MIN_COMMAND_TOKENS = 50_000;
const MAX_TOKENS = 1_000_000;
export type Settings = { enabled: boolean; minTokens: number; afterMinutes: number };
export const DEFAULT_SETTINGS: Readonly<Settings> = { enabled: true, minTokens: 200_000, afterMinutes: 54 };

export function loadSettings(file: string): Settings {
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		return {
			enabled: typeof raw?.enabled === "boolean" ? raw.enabled : DEFAULT_SETTINGS.enabled,
			minTokens: Number.isSafeInteger(raw?.minTokens) && raw.minTokens > 0 && raw.minTokens <= MAX_TOKENS
				? raw.minTokens : DEFAULT_SETTINGS.minTokens,
			// Even the late-timer grace period must fit in the reported one-hour lifetime.
			afterMinutes: typeof raw?.afterMinutes === "number" && raw.afterMinutes > 0 && raw.afterMinutes <= 56
				? raw.afterMinutes : DEFAULT_SETTINGS.afterMinutes,
		};
	} catch {
		return { ...DEFAULT_SETTINGS };
	}
}

export function saveSettings(file: string, settings: Settings): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
		renameSync(tmp, file);
	} finally {
		rmSync(tmp, { force: true });
	}
}

export function parseCommand(args: string): "status" | "invalid" | Partial<Settings> {
	const text = args.trim();
	if (!text) return "status";
	if (text === "on" || text === "off") return { enabled: text === "on" };
	const match = /^min\s+(\d+)$/.exec(text);
	const minTokens = Number(match?.[1]);
	if (minTokens >= MIN_COMMAND_TOKENS && minTokens <= MAX_TOKENS) return { minTokens };
	return "invalid";
}

type Completion = { value: string; label: string; description?: string };
const SUBCOMMANDS: Completion[] = [
	{ value: "on", label: "on", description: "Compact large idle sessions before the prompt cache expires" },
	{ value: "off", label: "off", description: "Never compact while idle" },
	{ value: "min ", label: "min <tokens>", description: "Smallest context that is compacted (50000 to 1000000)" },
];
const MIN_SUGGESTIONS = ["100000", "200000", "300000", "500000"];

/** Suggestions for what can follow `/idle-compact `. */
export function commandCompletions(prefix: string): Completion[] | null {
	const text = String(prefix ?? "").replace(/^\s+/, "").toLowerCase();
	const min = /^min\s+(\S*)$/.exec(text);
	const items = min
		? MIN_SUGGESTIONS.filter(value => value.startsWith(min[1])).map(value => ({ value: `min ${value}`, label: value, description: `${Number(value) / 1000}k tokens` }))
		: /\s/.test(text) ? [] : SUBCOMMANDS.filter(item => item.value.startsWith(text));
	return items.length ? items : null;
}

export function tokenFloor(settings: Settings, contextWindow?: number): number {
	return contextWindow && contextWindow > 0 ? Math.min(settings.minTokens, Math.floor(contextWindow / 2)) : settings.minTokens;
}
