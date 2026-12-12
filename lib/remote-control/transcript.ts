// The live transcript of an attached session: pi message and tool events → reducer ops, the streaming assistant
// message, running tool states and the entries already sent (DESIGN.md §6.2, §8.5). No pi imports.
//
// While the session is detached only the cheap state a later snapshot needs is kept (references to the live
// message and to tool results, the ids of seen entries); no items are built and no tool output is extracted.
import { readFileChunk as readSentFileChunk, sentFile, type SentFile } from "./files.ts";
import {
	appendedEntryItem,
	assistantItem,
	BLOCK_TEXT_MAX,
	branchToSnapshot,
	contentText,
	fitSnapshot,
	type Item,
	noteItem,
	noticeItem,
	SNAPSHOT_ITEMS,
	SNAPSHOT_MAX_BYTES,
	tailOutput,
	type ToolFields,
	toolResultFields,
	userItem,
} from "./items.ts";
import { clipDelta, realTimers, StreamBuffer, type Timers, ToolOutThrottle } from "./stream.ts";
import { ImageDecodeCache } from "./stored-images.ts";
import { subagentToolRunId } from "./subagent-links.ts";
import { type FileToolExecution, fitToolFileItem, isFileToolName, toolFileFields, ToolFiles, type ToolFileBranchCursor, type ToolFileScope, type ToolFilesProjection } from "./tool-files.ts";
import { MessageAttachments, type AttachmentInbox } from "./attachments.ts";
import { UserFiles } from "./user-files.ts";

type Any = any;

/** Text and thinking deltas are coalesced and flushed this often. */
export const FLUSH_MS = 80;
/** A streaming message with other sub-events (tool-call arguments) is re-sent whole at most this often. */
export const PARTIAL_SET_MS = 250;
/** Running tool output, per tool. */
export const TOOL_OUT_MS = 250;

/** Tool fields by toolCallId. A result that arrives while detached is kept as is and converted when asked for. */
export class ToolStates {
	fields = new Map<string, ToolFields>();
	raw = new Map<string, { result: Any; isError: boolean; ms?: number; run?: string }>();

	get(id: string): ToolFields | undefined {
		const r = this.raw.get(id);
		if (r) {
			this.raw.delete(id);
			const f = toolResultFields(r.result, r.isError, r.ms);
			if (r.run) f.run = r.run;
			this.fields.set(id, f);
		}
		return this.fields.get(id);
	}

	set(id: string, f: ToolFields): void {
		this.raw.delete(id);
		this.fields.set(id, f);
	}

	setRaw(id: string, result: Any, isError: boolean, ms?: number, run?: string): void {
		this.fields.delete(id);
		this.raw.set(id, { result, isError, ms, run });
	}

	clear(): void {
		this.fields.clear();
		this.raw.clear();
	}
}

/** A live user message's session entry: its id and, when it has other versions, its `alt` (DESIGN.md §16.1). */
export type UserEntryInfo = { id: string; alt?: number };

/** How long a live user `add` waits in all for its session entry before it keeps a local id, and how often it looks. */
export const USER_ENTRY_WAIT_MS = 150;
export const USER_ENTRY_RETRY_MS = 25;

export type TranscriptOptions = {
	send: (op: object) => boolean;
	/** The entry pi wrote for this user message object, once it exists (a tick after `message_end`). */
	userEntry?: (message: Any) => UserEntryInfo | undefined;
	/** The current branch: entries appended before a live user message are sent before its `add`. */
	branch?: () => Any[];
	branchCursor?: () => ToolFileBranchCursor | undefined;
	/** A fresh snapshot, sent when a user message that kept a local id turns up on the branch later. */
	resync?: () => void;
	/** Items are built and sent only while this is true. */
	attached: () => boolean;
	/** Connected with at least one viewer: deltas and running tool output are streamed. */
	streaming: () => boolean;
	/** False when this session cannot open the file-backed subagent view. */
	includeSubagentRuns?: boolean;
	builtinFileTools?: () => ReadonlySet<string>;
	timers?: Timers;
};

function recordItemFiles(files: Map<string, number>, item: Item): void {
	if (item.k !== "assistant" || !Array.isArray(item.blocks)) return;
	for (const block of item.blocks) {
		if (block.t === "tool" && block.name === "send_file" && block.status === "ok" && block.file) files.set(block.file.id, block.file.size);
	}
}

export class Transcript {
	opts: TranscriptOptions;
	timers: Timers;
	seq = 0;
	/** The assistant message being streamed. */
	live: { id: string; message: Any } | undefined;
	buffer = new StreamBuffer();
	flushTimer: unknown;
	lastPartialSet = -Infinity;
	tools = new ToolStates();
	// Results not yet persisted on the branch. Never put file fields in the ungated ToolStates cache.
	liveFiles = new Map<string, SentFile>();
	announcedFiles?: Map<string, number>;
	private userFiles?: UserFiles;
	private attachments?: MessageAttachments;
	private toolFiles?: ToolFiles;
	private imageCache?: ImageDecodeCache;
	private fileGeneration = 0;
	private pendingFileExecutions = new Map<string, FileToolExecution>();
	private savedFileExecutions = new WeakMap<object, FileToolExecution>();
	projectedTools = {
		get: (id: string) => {
			const fields = this.tools.get(id), file = this.announcedFiles && this.liveFiles.get(id);
			return file ? { ...fields, file } : fields;
		},
	};
	toolOut: ToolOutThrottle;
	/** Branch entries the hub already has (from a snapshot or an `add`), so the entry scan never re-sends them. */
	seen = new Set<string>();
	/**
	 * A live user message whose `add` waits for its session entry (pi writes it right after the `message_end`
	 * handlers return), and every op sent (or snapshot asked for) meanwhile, so the hub gets them in order.
	 */
	heldUser: { message: Any; since: number; timer: unknown; queue: (object | (() => void))[] } | undefined;
	/** A user message sent with a local id because its entry was not found in time; a snapshot follows once it is. */
	lateUser: Any;
	/** Bash runs found by the scan before a held user `add`, reported by the next `scanAppended`. */
	bashFound = 0;

	constructor(opts: TranscriptOptions) {
		this.opts = opts;
		this.timers = opts.timers ?? realTimers;
		this.toolOut = new ToolOutThrottle(TOOL_OUT_MS, (id, out) => this.send({ t: "tool", id, out }), opts.streaming, this.timers);
	}

	/** Every op of this session goes through here: behind a held user `add` it waits for that add. */
	send(op: object): boolean {
		if (!this.heldUser) return this.opts.send(op);
		this.heldUser.queue.push(op);
		return this.opts.attached();
	}

	/** Runs `fn` now, or behind a held user `add` (a snapshot is built when it is sent, not while the add waits). */
	whenSent(fn: () => void): void {
		if (this.heldUser) this.heldUser.queue.push(fn);
		else fn();
	}

	private userEntryOf(message: Any): UserEntryInfo | undefined {
		try {
			return this.opts.userEntry?.(message);
		} catch {
			return undefined;
		}
	}

	/** The held add's timer: looks again for a bounded time before falling back to a local id. */
	private retryUser(): void {
		const held = this.heldUser;
		if (!held) return;
		const entry = this.userEntryOf(held.message);
		if (!entry && this.timers.now() - held.since < USER_ENTRY_WAIT_MS) {
			held.timer = this.timers.setTimeout(() => this.retryUser(), USER_ENTRY_RETRY_MS);
			return;
		}
		this.flushUser(entry);
	}

	/**
	 * Sends the held user `add` (with its entry id when pi has written the entry, else a local id), then the queue.
	 * Entries appended before it that the hub has not had go first. The user entry is not marked seen, so the entry
	 * scan never takes it as the point before which everything was sent.
	 */
	flushUser(found?: UserEntryInfo): void {
		const held = this.heldUser;
		if (!held) return;
		this.heldUser = undefined;
		this.timers.clearTimeout(held.timer);
		const entry = found ?? this.userEntryOf(held.message);
		let branch: Any[] = [];
		if (entry) {
			try {
				branch = this.opts.branch?.() ?? [];
			} catch {}
			const at = branch.findIndex((e) => e?.id === entry.id);
			if (at > 0) this.bashFound += this.scanRange(branch, at);
		} else this.lateUser = held.message;
		const userFiles = this.userFiles;
		const item = userItem(entry?.id ?? this.nextId(), held.message);
		if (entry?.alt) item.alt = entry.alt;
		// A local id would change in the resync, so announce images only once pi has given the entry its id.
		const projected = entry && userFiles?.project([item], branch);
		const attachments = entry ? this.attachments?.project(item) : undefined;
		if (this.opts.send({ t: "add", item })) {
			if (projected) userFiles?.announce([item], projected);
			if (entry && attachments) this.attachments?.announce(entry.id, attachments);
		}
		for (const op of held.queue) {
			if (typeof op === "function") op();
			else this.opts.send(op);
		}
	}

	negotiateFiles(features: unknown, allowSentFiles = true, scope?: ToolFileScope, inbox?: AttachmentInbox): void {
		const names = Array.isArray(features) ? features : [];
		this.fileGeneration++;
		this.attachments = inbox ? new MessageAttachments(inbox, () => this.opts.branch?.() ?? []) : undefined;
		this.announcedFiles = allowSentFiles && names.includes("files") ? new Map() : undefined;
		this.imageCache?.clear();
		const userFiles = names.includes("user_files"), toolScope = names.includes("tool_files") ? scope : undefined;
		const cache = userFiles || toolScope ? new ImageDecodeCache(this.timers) : undefined;
		this.imageCache = cache;
		this.userFiles = cache && userFiles ? new UserFiles(cache) : undefined;
		// Pi doesn't save tool sources or hook-rewritten inputs. Only calls observed in this transcript
		// have execution evidence; older results use today's registry and the saved call arguments.
		this.toolFiles = cache && toolScope ? new ToolFiles({
			scope: toolScope, cache, includeSent: allowSentFiles,
			branch: () => this.opts.branch?.() ?? [], branchCursor: this.opts.branchCursor,
			execution: entry => this.savedFileExecutions.get(entry) ?? this.pendingFileExecutions.get(entry.message.toolCallId),
			builtins: () => this.opts.builtinFileTools?.(),
		}) : undefined;
	}

	/** An absent store disables only send_file reads. */
	readFileChunk(cmd: Any, storeDir?: () => string): { b64: string } | Promise<{ b64: string }> {
		const id = cmd.file;
		const prefix = typeof id === "string" ? id[0] : undefined;
		const toolFiles = this.toolFiles;
		if (prefix === "a") {
			if (!this.attachments) throw new Error("gone");
			return this.attachments.read(cmd);
		}
		if (prefix === "m") {
			if (!this.userFiles) throw new Error("bad_request");
			return this.userFiles.read(() => this.opts.branch?.() ?? [], cmd);
		}
		if (prefix === "r" || prefix === "p") {
			if (!toolFiles) throw new Error("bad_request");
			if (prefix === "r") return toolFiles.readImage(cmd);
			return toolFiles.readPath(cmd).then(data => {
				if (toolFiles !== this.toolFiles) throw new Error("bad_request");
				return data;
			});
		}
		if (!storeDir || prefix !== "f") throw new Error("bad_request");
		const generation = this.fileGeneration;
		const rowSize = this.announcedFiles?.get(id);
		const size = rowSize ?? toolFiles?.sentFileFromCatalog(id);
		if (size === undefined) throw new Error("bad_request");
		if (rowSize === undefined) toolFiles?.checkSentFileOnBranch(id, size);
		const files = rowSize !== undefined ? this.announcedFiles : new Map([[id, size]]);
		return readSentFileChunk(storeDir(), files, cmd).then(data => {
			if (generation !== this.fileGeneration) throw new Error("bad_request");
			const currentRow = this.announcedFiles?.get(id);
			if (size !== (currentRow ?? toolFiles?.sentFileFromCatalog(id))) throw new Error("bad_request");
			if (rowSize === undefined || currentRow === undefined) toolFiles?.checkSentFileOnBranch(id, size);
			return data;
		});
	}

	async statFile(cmd: Any) {
		const toolFiles = this.toolFiles;
		if (!toolFiles) throw new Error("bad_request");
		const data = await toolFiles.stat(cmd.file);
		if (toolFiles !== this.toolFiles) throw new Error("bad_request");
		return data;
	}

	/** Tree navigation must not overlay a completion from the branch we just left. */
	branchChanged(): void {
		this.toolFiles?.branchChanged();
		this.attachments?.clear();
		this.liveFiles.clear();
		this.pendingFileExecutions.clear();
		if (this.announcedFiles) this.announcedFiles = new Map();
		// Until the replacement snapshot is sent, live branch checks reject removed links as gone.
		this.imageCache?.clear();
	}

	nextId(): string {
		return `l${++this.seq}`;
	}

	liveItem(): Item {
		return assistantItem(this.live!.id, this.live!.message, false, this.projectedTools);
	}

	cancelFlush(): void {
		if (this.flushTimer !== undefined) this.timers.clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		this.buffer.clear();
	}

	scheduleFlush(ms: number): void {
		if (this.flushTimer === undefined) this.flushTimer = this.timers.setTimeout(() => this.flush(), ms);
	}

	flush(): void {
		this.flushTimer = undefined;
		if (!this.live) return this.buffer.clear();
		if (this.buffer.dirty) {
			const wait = this.lastPartialSet + PARTIAL_SET_MS - this.timers.now();
			if (wait > 0) return this.scheduleFlush(wait);
		}
		const f = this.buffer.take();
		if (f?.kind === "set") this.sendPartialSet();
		else if (f?.kind === "delta") this.send({ t: "delta", id: this.live.id, parts: f.parts });
	}

	private sendAssistant(t: "add" | "set", item: Item): void {
		if (this.send({ t, item }) && this.announcedFiles) recordItemFiles(this.announcedFiles, item);
	}

	sendPartialSet(): void {
		this.lastPartialSet = this.timers.now();
		this.sendAssistant("set", this.liveItem());
	}

	// ---------- pi events ----------

	/** `message_start`. Only assistant messages are tracked here. */
	messageStart(message: Any): void {
		if (message?.role !== "assistant") return;
		this.cancelFlush();
		this.live = { id: this.nextId(), message };
		this.lastPartialSet = -Infinity;
		if (this.opts.attached()) this.sendAssistant("add", this.liveItem());
	}

	/** `message_update` of the live assistant message. */
	messageUpdate(message: Any, ev: Any): void {
		if (!this.live) return;
		this.live.message = message;
		// Without viewers nothing streams; boundary `set`s (and a `set` when a viewer arrives) keep the hub right.
		if (!this.opts.attached() || !this.opts.streaming()) return this.cancelFlush();
		if (ev?.type === "text_delta" || ev?.type === "thinking_delta") {
			const block = message?.content?.[ev.contentIndex];
			const text = String((ev.type === "text_delta" ? block?.text : block?.thinking) ?? "");
			const delta = String(ev.delta ?? "");
			const part = clipDelta(text.length - delta.length, delta, BLOCK_TEXT_MAX);
			this.buffer.push(ev.contentIndex, ev.type === "text_delta" ? "text" : "think", part);
		} else {
			this.buffer.markDirty();
		}
		if (this.buffer.pending) this.scheduleFlush(FLUSH_MS);
	}

	/** `message_end`: the final `set` of an assistant message, or the `add` of a user message. */
	messageEnd(message: Any): void {
		if (message?.role === "assistant") {
			const id = this.live?.id ?? this.nextId();
			// The final set carries everything still buffered.
			this.cancelFlush();
			this.live = undefined;
			if (this.opts.attached()) this.sendAssistant("set", assistantItem(id, message, true, this.projectedTools));
		} else if (message?.role === "user") {
			if (!this.opts.attached()) return;
			this.flushUser();
			this.heldUser = { message, since: this.timers.now(), timer: this.timers.setTimeout(() => this.retryUser(), 0), queue: [] };
		}
	}

	toolStart(id: string, toolName?: string): void {
		if (isFileToolName(toolName)) this.pendingFileExecutions.set(id, { builtin: this.opts.builtinFileTools?.().has(toolName) ?? false });
		this.liveFiles.delete(id);
		this.tools.set(id, { status: "running" });
		if (this.opts.attached()) this.send({ t: "tool", id, status: "running" });
	}

	/** `tool_result`: input is the validated argument object pi executed, after any `tool_call` hooks. */
	toolResult(id: string, path: unknown): void {
		const execution = this.pendingFileExecutions.get(id);
		if (execution?.builtin && typeof path === "string") execution.path = path;
	}

	toolUpdate(id: string, partialResult: Any, toolName?: string): void {
		const run = this.opts.includeSubagentRuns === false ? undefined : subagentToolRunId(toolName, partialResult?.details);
		const s = this.tools.get(id);
		// A foreground `subagent` call names its run while it runs; the link is sent once (DESIGN.md §11.5).
		if (run && s && s.run !== run) {
			s.run = run;
			if (this.opts.attached()) this.send({ t: "tool", id, run });
		}
		if (!this.opts.attached()) return;
		const out = tailOutput(contentText(partialResult?.content));
		if (s) s.out = out;
		this.toolOut.offer(id, out);
	}

	toolEnd(id: string, result: Any, isError: boolean, ms?: number, toolName?: string): void {
		this.toolOut.finish(id);
		const run = this.opts.includeSubagentRuns === false ? undefined : subagentToolRunId(toolName, result?.details) ?? this.tools.fields.get(id)?.run;
		const file = sentFile(toolName, result, isError);
		if (file) this.liveFiles.set(id, file);
		if (!this.opts.attached()) return this.tools.setRaw(id, result, isError, ms, run);
		const fields = toolResultFields(result, isError, ms);
		if (run) fields.run = run;
		this.tools.set(id, fields);
		const files = this.announcedFiles;
		if (this.send({ t: "tool", id, ...fields, ...(file && files && { file }) }) && file && files) files.set(file.id, file.size);
	}

	/** `turn_end`: these results are now persisted. Use the saved content, not the tool-end payload. */
	finishToolBatch(messageEntryId: string | undefined, entryIds: string[] | undefined): void {
		if (!entryIds?.length) return;
		const ids = new Set(entryIds);
		if (this.pendingFileExecutions.size) {
			const cursor = this.opts.branchCursor?.();
			for (const entry of cursor ? entryIds.map(cursor.entry) : this.opts.branch?.() ?? []) {
				if (entry?.type !== "message" || entry.message?.role !== "toolResult" || !ids.has(entry.id)) continue;
				const id = entry.message.toolCallId;
				const execution = this.pendingFileExecutions.get(id);
				if (execution) {
					this.savedFileExecutions.set(entry, execution);
					this.pendingFileExecutions.delete(id);
				}
			}
		}
		if (!this.toolFiles || !this.opts.attached()) return;
		this.whenSent(() => {
			const toolFiles = this.toolFiles;
			if (!toolFiles || !this.opts.attached()) return;
			const includeSent = !!this.announcedFiles;
			const projected = toolFiles.project();
			if (entryIds.some(id => projected.results.has(id))) {
				const turn = (this.opts.branch?.() ?? []).filter(entry => entry.id === messageEntryId || ids.has(entry.id));
				const { items } = branchToSnapshot(turn, undefined, 1, includeSent, this.opts.includeSubagentRuns, projected.results);
				const item = items[0];
				if (item && item.id === messageEntryId && Array.isArray(item.blocks)) {
					fitToolFileItem(item);
					for (const block of item.blocks) {
						if (block.t !== "tool") continue;
						const fields = toolFileFields(block);
						if (!Object.keys(fields).length) continue;
						if (this.opts.send({ t: "tool", id: block.id, ...fields })) toolFiles.announceFields(fields, projected);
					}
				}
			}
			if (toolFiles.catalogChanged(projected.catalog) && this.opts.send({ t: "tool_files", toolFiles: projected.catalog })) toolFiles.announceCatalog(projected);
		});
	}

	/** `agent_settled`: every tool result is on the branch now. */
	settled(): void {
		this.tools.clear();
		this.liveFiles.clear();
		this.pendingFileExecutions.clear();
	}

	/** The first viewer arrived: send what streaming skipped. */
	viewersArrived(): void {
		if (this.live && this.opts.attached()) {
			this.cancelFlush();
			this.sendPartialSet();
		}
		this.toolOut.flushAll();
	}

	/** §25: a pi notification, live only (a snapshot rebuilt from the branch does not repeat it). */
	notice(level: "info" | "warning" | "error", text: string, now = Date.now()): void {
		if (this.opts.attached()) this.send({ t: "add", item: noticeItem(this.nextId(), now, level, text) });
	}

	/** A `note` item that is not a branch entry (a compaction failure). */
	note(title: string, text: string, now = Date.now()): void {
		if (this.opts.attached()) this.send({ t: "add", item: noteItem(this.nextId(), now, "info", title, text) });
	}

	// ---------- branch ----------

	markSeen(branch: Any[]): void {
		for (const e of branch) this.seen.add(e.id);
	}

	snapshot(branch: Any[], alts?: Map<string, number>): { items: Item[]; truncated: number; toolFiles?: ToolFilesProjection["catalog"] } {
		return this.buildSnapshot(branch, alts).snap;
	}

	/**
	 * Snapshot of the branch plus the live message. Pending deltas are dropped: the snapshot already carries the
	 * live message as it is now, and applying them again would duplicate text.
	 */
	private buildSnapshot(branch: Any[], alts?: Map<string, number>) {
		this.markSeen(branch);
		if (this.lateUser && branch.some((e) => e?.type === "message" && e.message === this.lateUser)) this.lateUser = undefined;
		this.cancelFlush();
		const toolFiles = this.toolFiles?.project(branch);
		const snap = branchToSnapshot(branch, this.projectedTools, SNAPSHOT_ITEMS - (this.live ? 1 : 0), !!this.announcedFiles, this.opts.includeSubagentRuns, toolFiles?.results);
		if (alts?.size) for (const item of snap.items) {
			const alt = item.k === "user" ? alts.get(item.id) : undefined;
			if (alt) item.alt = alt;
		}
		if (this.live) {
			snap.items.push(this.liveItem());
			this.lastPartialSet = this.timers.now();
		}
		const projected = this.userFiles?.project(snap.items, branch);
		const attachments = this.attachments && new Map(snap.items.map(item => [item.id, this.attachments!.project(item)]));
		if (toolFiles) for (const item of snap.items) fitToolFileItem(item);
		const reserved = toolFiles ? Buffer.byteLength(JSON.stringify(toolFiles.catalog)) + ',"toolFiles":'.length : 0;
		const fitted = fitSnapshot(snap, SNAPSHOT_MAX_BYTES - reserved);
		return { snap: toolFiles ? { ...fitted, toolFiles: toolFiles.catalog } : fitted, projected, toolFiles, attachments };
	}

	/** `alts`: `alt` of the user entries that have other versions (§16.1). */
	sendSnapshot(branch: Any[], alts?: Map<string, number>): void {
		this.whenSent(() => {
			const userFiles = this.userFiles;
			const { snap, projected, toolFiles, attachments } = this.buildSnapshot(branch, alts);
			if (!this.opts.send({ t: "snapshot", ...snap })) return;
			if (this.announcedFiles) {
				const files = new Map<string, number>();
				for (const item of snap.items) recordItemFiles(files, item);
				this.announcedFiles = files;
			}
			if (projected) userFiles?.announce(snap.items, projected, true);
			if (attachments && this.attachments) {
				this.attachments.clear();
				for (const item of snap.items) this.attachments.announce(item.id, attachments.get(item.id) ?? []);
			}
			if (toolFiles && this.toolFiles) {
				this.toolFiles.replaceRows();
				for (const item of snap.items) if (item.k === "assistant" && Array.isArray(item.blocks)) {
					for (const block of item.blocks) if (block.t === "tool") this.toolFiles.announceFields(toolFileFields(block), toolFiles);
				}
				this.toolFiles.announceCatalog(toolFiles);
			}
		});
	}

	/**
	 * Entries appended since the last scan that pi announces with no `message_end` (`!command` runs, custom
	 * messages) are sent as `add`s. Returns how many bash runs were found.
	 */
	scanAppended(branch: Any[]): number {
		const late = this.lateUser;
		if (late && branch.some((e) => e?.type === "message" && e.message === late)) {
			// Its entry turned up after the add went out with a local id: a snapshot gives the hub the real id.
			this.lateUser = undefined;
			this.opts.resync?.();
		}
		const bash = this.bashFound + this.scanRange(branch, branch.length);
		this.bashFound = 0;
		return bash;
	}

	/** `scanAppended` for the entries before `end`. */
	private scanRange(branch: Any[], end: number): number {
		let i = end;
		while (i > 0 && !this.seen.has(branch[i - 1].id)) i--;
		const attached = this.opts.attached();
		let bash = 0;
		for (; i < end; i++) {
			const e = branch[i];
			this.seen.add(e.id);
			if (e?.type === "message" && e.message?.role === "bashExecution") bash++;
			if (!attached) continue;
			const item = appendedEntryItem(e, this.opts.includeSubagentRuns);
			if (item) this.send({ t: "add", item });
		}
		return bash;
	}

	/** Detach or shutdown: no timers left. The live message, tool states and seen entries stay for a re-attach. */
	stop(): void {
		if (this.heldUser) this.timers.clearTimeout(this.heldUser.timer);
		this.heldUser = undefined;
		this.lateUser = undefined;
		this.negotiateFiles(undefined);
		this.cancelFlush();
		this.toolOut.clear();
	}
}
