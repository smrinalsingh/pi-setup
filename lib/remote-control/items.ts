// Session entries / agent messages → Pi Remote transcript items (DESIGN.md §5.2, §8.5). No pi imports:
// messages and entries are handled as plain JSON-shaped data.
import { sentFile, type SentFile } from "./files.ts";
import { IMAGES_NOT_RESENT, IMAGES_NOT_RESENT_ENTRY, WAITING_NOT_SENT, WAITING_NOT_SENT_ENTRY } from "./stop-pending.ts";
import { agentNoteFields, subagentToolRunId } from "./subagent-links.ts";
import type { ToolFilesProjection } from "./tool-files.ts";

export const OUT_HEAD = 2000;
export const OUT_TAIL = 4000;
export const ARG_MAX = 2000;
export const ARG_KEEP = 1500;
export const SNAPSHOT_ITEMS = 400;
/** Text and thinking blocks longer than this are cut with a marker (DESIGN.md §8.5). */
export const BLOCK_TEXT_MAX = 512_000;
/** Keep snapshot frames well under the hub's 8 MiB agent frame limit. */
export const SNAPSHOT_MAX_BYTES = 7 * 1024 * 1024;

type Any = any;

/** `run`: the run id a `subagent` tool call returned (DESIGN.md §11.5); only ever set on `subagent` tool blocks. */
export type ToolFields = { status?: "pending" | "running" | "ok" | "error"; out?: string | null; outLen?: number | null; ms?: number | null; run?: string; file?: SentFile };

export type Item = { id: string; k: string; ts: number; [key: string]: unknown };

/** Running and finished tool fields by toolCallId (a Map, or the agent's ToolStates). */
export type ToolLookup = { get(id: string): ToolFields | undefined };

/** First BLOCK_TEXT_MAX characters plus a marker when longer. */
export function cutBlockText(text: string): string {
	if (text.length <= BLOCK_TEXT_MAX) return text;
	return `${text.slice(0, BLOCK_TEXT_MAX)}\n… [${text.length - BLOCK_TEXT_MAX} characters omitted]`;
}

/** First 2000 + marker + last 4000 characters when longer than 6000. */
export function truncateOutput(text: string): string {
	if (text.length <= OUT_HEAD + OUT_TAIL) return text;
	const omitted = text.length - OUT_HEAD - OUT_TAIL;
	return `${text.slice(0, OUT_HEAD)}\n… [${omitted} characters omitted] …\n${text.slice(-OUT_TAIL)}`;
}

/** Tail of partial output for a running tool. */
export const tailOutput = (text: string) => (text.length <= OUT_TAIL ? text : text.slice(-OUT_TAIL));

/** Deep copy; strings longer than 2000 characters are cut to 1500 plus a marker. */
export function truncateArgs(value: unknown, depth = 0): unknown {
	if (typeof value === "string") return value.length > ARG_MAX ? `${value.slice(0, ARG_KEEP)}… [${value.length - ARG_KEEP} more characters]` : value;
	if (value === null || typeof value !== "object") return value;
	if (depth > 64) return null;
	if (Array.isArray(value)) return value.map((v) => truncateArgs(v, depth + 1));
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = truncateArgs(v, depth + 1);
	return out;
}

/** Text of string or content-block content. Images are not text. */
export function contentText(content: Any): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b?.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

export const countImages = (content: Any): number => (Array.isArray(content) ? content.filter((b) => b?.type === "image").length : 0);

export const tsOf = (msg: Any, entry?: Any): number =>
	typeof msg?.timestamp === "number" ? msg.timestamp : entry?.timestamp ? Date.parse(entry.timestamp) || 0 : 0;

export function userItem(id: string, msg: Any, entry?: Any): Item {
	return { id, k: "user", ts: tsOf(msg, entry), text: contentText(msg.content), images: countImages(msg.content) };
}

export function usageOf(u: Any) {
	if (!u) return null;
	return {
		input: u.input ?? 0,
		output: u.output ?? 0,
		cacheRead: u.cacheRead ?? 0,
		cacheWrite: u.cacheWrite ?? 0,
		cost: u.cost?.total ?? 0,
	};
}

/** Blocks stay index-aligned with `msg.content`, so streamed `delta` parts can use pi's contentIndex. */
export function assistantBlocks(content: Any, tools?: ToolLookup): Any[] {
	if (!Array.isArray(content)) return [];
	return content.map((b: Any) => {
		if (b?.type === "text") return { t: "text", text: cutBlockText(String(b.text ?? "")) };
		if (b?.type === "thinking") return { t: "think", text: cutBlockText(String(b.thinking ?? "")), redacted: !!b.redacted };
		if (b?.type === "toolCall") {
			const { file, ...fields } = tools?.get(String(b.id ?? "")) ?? {};
			return {
				t: "tool",
				id: String(b.id ?? ""),
				name: String(b.name ?? ""),
				args: truncateArgs(b.arguments ?? {}),
				status: "pending",
				out: null,
				outLen: null,
				ms: null,
				...fields,
				...(b.name === "send_file" && fields.status === "ok" && file && { file }),
			};
		}
		// Unknown block kinds keep their slot so later indices still line up.
		return { t: "text", text: "" };
	});
}

export function assistantItem(id: string, msg: Any, done: boolean, tools?: ToolLookup, entry?: Any): Item {
	return {
		id,
		k: "assistant",
		ts: tsOf(msg, entry),
		done,
		model: msg.model ?? null,
		stop: done ? (msg.stopReason ?? null) : null,
		error: done ? (msg.errorMessage ?? null) : null,
		usage: done ? usageOf(msg.usage) : null,
		blocks: assistantBlocks(msg.content, tools),
	};
}

export function bashItem(id: string, msg: Any, entry?: Any): Item {
	return {
		id,
		k: "bash",
		ts: tsOf(msg, entry),
		command: String(msg.command ?? ""),
		output: truncateOutput(String(msg.output ?? "")),
		exit: typeof msg.exitCode === "number" ? msg.exitCode : null,
		cancelled: !!msg.cancelled,
	};
}

export function noteItem(id: string, ts: number, sub: "compaction" | "branch" | "custom" | "info" | "agent", title: string, text: string): Item {
	return { id, k: "note", ts, sub, title, text };
}

/** §25: a pi notification (`ctx.ui.notify`) shown in the panel only; it is not a branch entry. */
export function noticeItem(id: string, ts: number, level: "info" | "warning" | "error", text: string): Item {
	return { id, k: "note", ts, sub: "notice", level, title: level === "info" ? "Notice" : level === "warning" ? "Warning" : "Error", text };
}

/** A custom message's own one-line headline (`details.title`, as shells' `shell-event` sets it), else its type. */
function customTitle(msg: Any): string {
	const own = msg.details?.title;
	const title = typeof own === "string" ? own.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, 200) : "";
	return title || String(msg.customType ?? "custom");
}

/**
 * Custom message (role `custom` or a `custom_message` entry) with display true. pi-subagents' messages become
 * `sub: "agent"` notes with pi-subagents' headline and the run they are about (DESIGN.md §11.5).
 */
export function customNote(id: string, msg: Any, entry?: Any, includeSubagentRuns = true): Item {
	const agent = agentNoteFields(msg.customType, msg.details);
	if (!agent) return noteItem(id, tsOf(msg, entry), "custom", customTitle(msg), contentText(msg.content));
	const item = noteItem(id, tsOf(msg, entry), "agent", agent.title, contentText(msg.content));
	if (includeSubagentRuns && agent.run) item.run = agent.run;
	return item;
}

/** Final tool fields from a tool-result shaped value (`toolResult` message or `tool_execution_end.result`). */
export function toolResultFields(result: Any, isError?: boolean, ms?: number): ToolFields {
	const text = contentText(result?.content);
	return {
		status: (isError ?? result?.isError) ? "error" : "ok",
		out: truncateOutput(text),
		outLen: text.length,
		ms: typeof ms === "number" ? Math.round(ms) : typeof result?.durationMs === "number" ? Math.round(result.durationMs) : null,
	};
}

/**
 * Item for a newly appended entry that pi announces to extensions with no `message_end`: `!command` runs
 * (bashExecution) and custom messages (shown ones). Undefined for every other entry.
 */
export function appendedEntryItem(e: Any, includeSubagentRuns = true): Item | undefined {
	if (e?.type === "custom" && typeof e.data?.text === "string") {
		if (e.customType === WAITING_NOT_SENT_ENTRY) return noteItem(e.id, tsOf(undefined, e), "info", WAITING_NOT_SENT, e.data.text);
		if (e.customType === IMAGES_NOT_RESENT_ENTRY) return noteItem(e.id, tsOf(undefined, e), "info", IMAGES_NOT_RESENT, e.data.text);
	}
	if (e?.type === "custom_message") return e.display ? customNote(e.id, e, e, includeSubagentRuns) : undefined;
	if (e?.type !== "message") return undefined;
	if (e.message?.role === "bashExecution") return bashItem(e.id, e.message, e);
	if (e.message?.role === "custom" && e.message.display) return customNote(e.id, e.message, e, includeSubagentRuns);
	return undefined;
}

/**
 * Snapshot items from `getBranch()`. Tool results fill their tool block; `live` tool fields (running tools whose
 * results are not on the branch yet) overlay blocks that are still pending. Newest `limit` items are kept.
 */
export function branchToSnapshot(entries: Any[], live?: ToolLookup, limit = SNAPSHOT_ITEMS, includeFiles = false, includeSubagentRuns = true, toolFiles?: ToolFilesProjection["results"]): { items: Item[]; truncated: number } {
	const items: Item[] = [];
	const toolBlocks = new Map<string, Any>();
	const attachFile = (block: Any, file?: SentFile) => {
		if (includeFiles && block.name === "send_file" && block.status === "ok" && file) block.file = file;
		else delete block.file;
	};
	for (const e of entries ?? []) {
		if (e?.type === "message") {
			const m = e.message;
			switch (m?.role) {
				case "user":
					items.push(userItem(e.id, m, e));
					break;
				case "assistant": {
					const item = assistantItem(e.id, m, true, undefined, e);
					for (const b of item.blocks as Any[]) if (b.t === "tool") toolBlocks.set(b.id, b);
					items.push(item);
					break;
				}
				case "toolResult": {
					const b = toolBlocks.get(m.toolCallId);
					if (b) {
						Object.assign(b, toolResultFields(m));
						const run = includeSubagentRuns ? subagentToolRunId(b.name, m.details) : undefined;
						if (run) b.run = run;
						if (includeFiles) attachFile(b, sentFile(m.toolName, m));
						if (b.status === "ok") Object.assign(b, toolFiles?.get(e.id));
					}
					break;
				}
				case "bashExecution":
					items.push(bashItem(e.id, m, e));
					break;
				case "custom":
					if (m.display) items.push(customNote(e.id, m, e, includeSubagentRuns));
					break;
			}
		} else if (e?.type === "custom_message" || e?.type === "custom") {
			const item = appendedEntryItem(e, includeSubagentRuns);
			if (item) items.push(item);
		} else if (e?.type === "compaction") {
			items.push(noteItem(e.id, tsOf(undefined, e), "compaction", "Context compacted", String(e.summary ?? "")));
		} else if (e?.type === "branch_summary") {
			items.push(noteItem(e.id, tsOf(undefined, e), "branch", "Branch summary", String(e.summary ?? "")));
		}
	}
	if (live) for (const [id, b] of toolBlocks) {
		if (b.status !== "pending") continue;
		const fields = live.get(id);
		if (fields) {
			const { file, ...rest } = fields;
			Object.assign(b, rest);
			if (!includeSubagentRuns) delete b.run;
			attachFile(b, file);
		}
	}
	const keep = Math.max(0, limit);
	const truncated = Math.max(0, items.length - keep);
	return { items: truncated ? items.slice(truncated) : items, truncated };
}

/**
 * Drops the oldest items until the snapshot frame fits `maxBytes`. Each item is serialised once and the frame
 * size is kept as a running total, so a big session costs one pass on pi's main thread.
 */
export function fitSnapshot(snap: { items: Item[]; truncated: number }, maxBytes = SNAPSHOT_MAX_BYTES): { items: Item[]; truncated: number } {
	const { items } = snap;
	const sizes = items.map((i) => Buffer.byteLength(JSON.stringify(i)));
	// `{"t":"snapshot","items":[…],"truncated":n}` plus a comma between items; 20 digits cover any count.
	let total = Buffer.byteLength(JSON.stringify({ t: "snapshot", items: [], truncated: 0 })) + 20 + Math.max(0, items.length - 1);
	for (const n of sizes) total += n;
	let drop = 0;
	while (drop < items.length && total > maxBytes) {
		total -= sizes[drop] + (drop < items.length - 1 ? 1 : 0);
		drop++;
	}
	return drop ? { items: items.slice(drop), truncated: snap.truncated + drop } : snap;
}

/** First user message text on the branch. */
export function firstUserText(entries: Any[]): string | undefined {
	for (const e of entries ?? []) if (e?.type === "message" && e.message?.role === "user") return contentText(e.message.content);
	return undefined;
}
