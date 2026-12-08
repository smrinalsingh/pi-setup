// Incremental, byte-bounded projection of a child pi session. Only a line's snapshot item
// (or tool completion fields) is retained, never the transcript or an extra item JSON cache.
import type { BoundedRead } from "./subagent-files.ts";
import { branchToSnapshot, noteItem, toolResultFields, type Item, type ToolFields } from "./items.ts";
import { subagentToolRunId } from "./subagent-links.ts";

export const SUB_GET_TAIL_ITEMS = 150;
export const SUB_GET_MAX_BYTES = 1024 * 1024;
export const MAX_ENTRIES = 400;
export const TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_ENTRY_BYTES = SUB_GET_MAX_BYTES;
const MAX_CONTENT_BLOCKS = 256;
export const READ_CHUNK_BYTES = TRANSCRIPT_BYTES;
export type SubGetReply = { items: Item[]; cursor: string; reset: boolean; truncated: number };
export type ChildFileReader = (from: number, max: number, signal?: AbortSignal) => Promise<BoundedRead | undefined>;

type Entry = { id: string; parentId?: string | null; item?: Item; result?: ToolFields; call?: string; ver: number; bytes: number };

/** Entries on the visible branch, newest leaf to root then reversed for display. */
export function branchOf<T extends { id: string; parentId?: string | null }>(entries: T[]): T[] {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const out: T[] = [];
	const seen = new Set<string>();
	let e = entries.at(-1);
	while (e && !seen.has(e.id)) {
		seen.add(e.id);
		out.push(e);
		e = e.parentId ? byId.get(e.parentId) : undefined;
	}
	return out.reverse();
}

/** A single tool-call block can itself contain thousands of JSON fields. Stop before copying any of them. */
function boundedEntry(value: unknown): boolean {
	let remaining = 4096;
	const visit = (v: unknown, depth: number): boolean => {
		if (--remaining < 0 || depth > 64) return false;
		if (v && typeof v === "object") {
			if (Array.isArray(v) && v.length > remaining) return false;
			for (const key in v) if (!visit((v as Record<string, unknown>)[key], depth + 1)) return false;
		}
		return true;
	};
	return visit(value, 0);
}

/** Pi entries are JSON objects. For an oversized line, scan only its top-level string fields;
 * a nested id (or an id inside message text) is not a branch link. Never buffer the body. */
class OversizedEntry {
	id?: string;
	parentId?: string;
	type?: string;
	private depth = 0;
	private quoted = false;
	private escaped = false;
	private value = false;
	private field?: string;
	private token = Buffer.alloc(2 * 1024); // enough for 256 JSON-escaped characters
	private length = -1;

	scan(buf: Buffer): void {
		for (const byte of buf) {
			if (this.quoted) {
				if (this.length >= 0) {
					if (this.length < this.token.length) this.token[this.length++] = byte;
					else this.length = -1;
				}
				if (this.escaped) this.escaped = false;
				else if (byte === 92) this.escaped = true;
				else if (byte === 34) {
					this.quoted = false;
					if (this.length < 0) continue;
					let text: string | undefined;
					try { text = JSON.parse(this.token.toString("utf8", 0, this.length)); } catch { /* invalid field */ }
					if (!this.value) this.field = text;
					else if (this.field === "id" || this.field === "parentId" || this.field === "type") this[this.field] = text;
				}
			} else if (byte === 34) {
				this.quoted = true;
				this.token[0] = byte;
				this.length = this.depth === 1 && (!this.value || this.field === "id" || this.field === "parentId" || this.field === "type") ? 1 : -1;
			} else if (byte === 123 || byte === 91) this.depth++;
			else if (byte === 125 || byte === 93) this.depth--;
			else if (this.depth === 1 && byte === 58) this.value = true;
			else if (this.depth === 1 && byte === 44) { this.value = false; this.field = undefined; }
		}
	}
}

export class ChildTranscript {
	epoch: string;
	seq = 0;
	oldestCursor = 0;
	key?: string;
	offset = 0;
	skipping = false;
	private oversized?: OversizedEntry;
	entries: Entry[] = [];
	bytes = 0;
	newEpoch: () => string;

	constructor(newEpoch = () => Math.random().toString(36).slice(2, 10)) {
		this.newEpoch = newEpoch;
		this.epoch = newEpoch();
	}

	async update(read: ChildFileReader, signal?: AbortSignal): Promise<boolean> {
		let r = await read(this.offset || -READ_CHUNK_BYTES, READ_CHUNK_BYTES, signal);
		if (!r || signal?.aborted) return false;
		if (this.key !== undefined && (r.key !== this.key || r.size < this.offset)) {
			r = await read(-READ_CHUNK_BYTES, READ_CHUNK_BYTES, signal);
			if (!r || signal?.aborted) return false;
			this.epoch = this.newEpoch();
			this.seq = this.oldestCursor = this.bytes = this.offset = 0;
			this.entries = [];
			this.oversized = undefined;
			this.skipping = false;
		}
		this.key = r.key;
		let start = 0;
		if (this.offset === 0 && r.from > 0) this.skipping = true;
		for (;;) {
			const nl = r.buf.indexOf(10, start);
			if (nl < 0) break;
			const line = r.buf.subarray(start, nl);
			if (!this.skipping) {
				if (this.oversized || line.length > MAX_ENTRY_BYTES) {
					this.oversized ??= new OversizedEntry();
					this.oversized.scan(line); this.appendStub(this.oversized);
				} else this.append(line);
			}
			this.oversized = undefined; this.skipping = false;
			start = nl + 1;
		}
		const rest = r.buf.subarray(start);
		if (!this.skipping && (this.oversized || rest.length > MAX_ENTRY_BYTES)) {
			this.oversized ??= new OversizedEntry();
			this.oversized.scan(rest);
		}
		this.offset = r.from + (this.skipping || this.oversized ? r.buf.length : start);
		return true;
	}

	private append(line: Buffer): void {
		try {
			const e = JSON.parse(line.toString("utf8"));
			if (typeof e?.id !== "string" || e.id.length > 256 || (e.parentId != null && (typeof e.parentId !== "string" || e.parentId.length > 256))) return;
			if (e.type === "session") return;
			const content = e.type === "message" ? e.message?.content : e.content;
			if ((Array.isArray(content) && content.length > MAX_CONTENT_BLOCKS) || !boundedEntry(e)) return this.appendStub(e);
			const entry: Entry = { id: e.id, parentId: e.parentId, ver: this.seq + 1, bytes: 0 };
			if (e.type === "message" && e.message?.role === "toolResult" && typeof e.message.toolCallId === "string") {
				entry.call = e.message.toolCallId;
				entry.result = toolResultFields(e.message);
				const run = subagentToolRunId("subagent", e.message.details);
				if (run) entry.result.run = run;
			} else entry.item = branchToSnapshot([e]).items[0];
			entry.bytes = Math.max(line.length + 1, Buffer.byteLength(JSON.stringify(entry)) + 16);
			if (entry.bytes > TRANSCRIPT_BYTES) return this.appendStub(e);
			this.retain(entry);
		} catch { /* Malformed session entry; continue at the next line. */ }
	}

	private appendStub(e: { id?: string; type?: string; parentId?: string | null }): void {
		if (e.type === "session" || typeof e.id !== "string" || e.id.length > 256 || (e.parentId != null && (typeof e.parentId !== "string" || e.parentId.length > 256))) return;
		const item = noteItem(e.id, 0, "info", "", "entry too large to show");
		const stub = { id: e.id, parentId: e.parentId, item, ver: this.seq + 1, bytes: 0 };
		stub.bytes = Buffer.byteLength(JSON.stringify(stub)) + 16;
		this.retain(stub);
	}

	private retain(entry: Entry): void {
		if (this.entries.length && this.entries.at(-1)!.id !== entry.parentId) this.epoch = this.newEpoch();
		this.seq++;
		this.entries.push(entry);
		this.bytes += entry.bytes;
		while (this.entries.length > MAX_ENTRIES || this.bytes > TRANSCRIPT_BYTES) {
			this.bytes -= this.entries.shift()!.bytes;
			this.oldestCursor = this.entries[0]?.ver ?? this.seq;
		}
	}

	cursor(): string { return `${this.epoch}.${this.seq}`; }

	page(cursor: unknown): SubGetReply {
		const match = typeof cursor === "string" ? /^([a-z0-9]+)\.(\d+)$/.exec(cursor) : null;
		const since = match?.[1] === this.epoch && Number(match[2]) >= this.oldestCursor && Number(match[2]) <= this.seq ? Number(match[2]) : undefined;
		const branch = branchOf(this.entries);
		// Match the parent snapshot reducer: a result updates the most recent preceding
		// block with this call id, never all blocks in the file that repeat an id.
		const rows: { item: Item; ver: number }[] = [];
		const calls = new Map<string, { row: typeof rows[number]; block: Record<string, unknown> }>();
		for (const e of branch) {
			if (e.item) {
				const row = { item: e.item, ver: e.ver };
				if (Array.isArray(e.item.blocks)) row.item = { ...e.item, blocks: e.item.blocks.map((b) => {
					if (b.t !== "tool") return b;
					const block = { ...b };
					calls.set(b.id, { row, block });
					return block;
				}) };
				rows.push(row);
			} else if (e.call && e.result) {
				const target = calls.get(e.call);
				if (!target) continue;
				const { run, ...fields } = e.result;
				Object.assign(target.block, fields);
				if (run && target.block.name === "subagent") target.block.run = run;
				target.row.ver = e.ver;
			}
		}
		let items = rows.filter((r) => since === undefined || r.ver > since).map((r) => r.item);
		let truncated = 0;
		if (since === undefined && items.length > SUB_GET_TAIL_ITEMS) { truncated = items.length - SUB_GET_TAIL_ITEMS; items = items.slice(truncated); }
		const sizes = items.map((i) => Buffer.byteLength(JSON.stringify(i)) + 1);
		let bytes = 2 + sizes.reduce((a, b) => a + b, 0), drop = 0;
		while (bytes > SUB_GET_MAX_BYTES && drop < sizes.length) bytes -= sizes[drop++];
		return { items: items.slice(drop), cursor: this.cursor(), reset: since === undefined && cursor != null, truncated: truncated + drop };
	}
}
