// Going back, editing a message and branching from the panel (DESIGN.md §16): the checks, the replies, the
// versions list, the `alt` counts, the hidden command's arguments and the session origin. No pi imports:
// entries are handled as plain JSON-shaped data in file order (`getEntries()`).
import { projectAttachments } from "./attachments.ts";
import { closeSync, constants as C, fstatSync, openSync, readSync } from "node:fs";
import { contentText } from "./items.ts";

type Any = any;

export const REWIND_COMMANDS = new Set(["rewind", "fork", "versions", "navigate"]);
export type RewindOp = "rewind" | "fork" | "versions" | "navigate";
/** The ops the hidden command runs (they need pi's command context). */
export type TreeOp = "rewind" | "fork" | "navigate" | "clone";

/** The command the agent registers and invokes itself to reach pi's tree and fork functions (§16.2). */
export const TREE_COMMAND = "rc-tree";

export const ENTRY_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** A live item's id before its entry is known (`Transcript.nextId`). pi's entry ids are hex, so never this. */
const LOCAL_ID = /^l\d+$/;
export const REWIND_TEXT_MAX = 100_000;
/** Total base64 characters of a reply's images. */
export const REWIND_IMAGES_MAX = 6 * 1024 * 1024;
/** The image types the hub keeps in a reply; any other image is counted as omitted. */
export const REWIND_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Images in one reply (§16.2); the rest are counted in `imagesOmitted`. */
export const REWIND_IMAGES_COUNT_MAX = 20;
export const IMAGES_OMITTED_MAX = 999;
export const VERSIONS_MAX = 20;
export const VERSION_TEXT_MAX = 200;
export const VERSION_MESSAGES_MAX = 99_999;
export const ALT_MAX = 99;

export const REWIND_ERRORS = {
	busy: "pi is working. Stop it first.",
	gone: "This message is no longer part of the conversation.",
	local: "This message cannot be used yet. Try again in a moment.",
	unsaved: "This session has not been saved yet.",
	/** `navigate` to the version already shown; not in §16.2 (the panel never offers it). */
	current: "This version is already shown.",
	/** A second `rewind`, `fork` or `navigate`, or a panel `prompt`, while one has not finished. */
	stillWorking: "pi is still working on the last request.",
	/** `rewind` of a first message that is itself the current leaf. */
	nothingBefore: "There is nothing before this message to go back to.",
	/** pi's tree navigation ended at another entry than the one asked for. */
	landedElsewhere: "pi went to a different point in the conversation.",
	/** `fork`: the session file cannot be read or its folder cannot be written. */
	notWritable: "The session file cannot be read or its folder cannot be written.",
	/** This extension's hidden command has no invocation name pi resolves to it. */
	noCommand: "Pi Remote's internal command is not available in this pi.",
	/** The forked session did not start in this process in time. */
	forkNotStarted: "pi did not open the new session.",
	badRequest: "bad_request",
} as const;

export type Entry = { type?: string; id: string; parentId?: string | null; timestamp?: string; message?: Any; customType?: string; data?: Any };

const isUserEntry = (e: Any): boolean => e?.type === "message" && e.message?.role === "user";

/** Refusal unless pi is idle, not compacting and has no pending messages. */
export function busyRefusal(s: { idle: boolean; compacting: boolean; pendingMessages: boolean }): string | undefined {
	return !s.idle || s.compacting || s.pendingMessages ? REWIND_ERRORS.busy : undefined;
}

/** An `input` this long before a fork was admitted still counts against it (it may still be in pi's preflight). */
export const FORK_INPUT_GRACE_MS = 2000;

/**
 * The check inside pi's own before-fork step (§16.2): refused when pi is no longer idle, or an `input` seen since
 * the fork was admitted (or shortly before) has not yet become a finished turn.
 */
export function forkAdmissionRefusal(s: {
	idle: boolean;
	compacting: boolean;
	pendingMessages: boolean;
	admittedAt: number;
	lastInputAt: number | undefined;
	lastSettledAt: number | undefined;
}): string | undefined {
	const busy = busyRefusal(s);
	if (busy) return busy;
	const input = s.lastInputAt;
	if (input !== undefined && input >= s.admittedAt - FORK_INPUT_GRACE_MS && !(s.lastSettledAt !== undefined && s.lastSettledAt >= input)) {
		return REWIND_ERRORS.busy;
	}
	return undefined;
}

export type RewindCheckInput = {
	op: RewindOp;
	entryId: unknown;
	idle: boolean;
	compacting: boolean;
	pendingMessages: boolean;
	/** Every entry of the session, in file order. */
	entries: Entry[];
	/** The current branch, root first. */
	branch: Entry[];
	/** The session file exists on disk (fork). */
	saved: boolean;
};

export type RewindCheck =
	| { ok: true; entry: Entry; /** `navigate`: the newest leaf under the version. */ target?: Entry }
	| { ok: false; error: string };

/** Every check the agent makes before one of the four commands (§16.2); it is the authority. */
export function checkRewind(input: RewindCheckInput): RewindCheck {
	const { entryId } = input;
	if (typeof entryId !== "string" || !ENTRY_ID.test(entryId)) return { ok: false, error: REWIND_ERRORS.badRequest };
	const busy = busyRefusal(input);
	if (busy) return { ok: false, error: busy };
	const entry = input.entries.find((e) => e?.id === entryId);
	if (!entry) return { ok: false, error: LOCAL_ID.test(entryId) ? REWIND_ERRORS.local : REWIND_ERRORS.gone };
	if (!isUserEntry(entry)) return { ok: false, error: REWIND_ERRORS.gone };
	const onBranch = input.branch.some((e) => e?.id === entryId);
	if (input.op === "navigate") {
		if (onBranch) return { ok: false, error: REWIND_ERRORS.current };
		const versions = versionIndex(input.entries);
		const anchor = versions.anchorOf(entry);
		const shown = input.branch.find((e) => isUserEntry(e) && versions.anchorOf(e) === anchor);
		// Only a row `versions` would list for the message on the branch.
		if (!shown || !versionRows(shown, versions).some((e) => e.id === entry.id)) return { ok: false, error: REWIND_ERRORS.gone };
		return { ok: true, entry, target: newestLeaf(entry, childrenIndex(input.entries), filePositions(input.entries)) };
	}
	if (!onBranch) return { ok: false, error: REWIND_ERRORS.gone };
	if (input.op === "fork" && !input.saved) return { ok: false, error: REWIND_ERRORS.unsaved };
	return { ok: true, entry };
}

/**
 * A tree move for pi's `navigateTree`: the entry to give it, the leaf it must leave (checked afterwards; `null` is
 * before the first entry), and the user message whose text the reply carries, if any.
 */
export type TreeMove = { target: string; expected: string | null; replyFrom?: Entry };

/** `rewind`: to before the message. pi does nothing when given the leaf itself, so then it is given the parent. */
export function rewindMove(entry: Entry, leafId: string | null): TreeMove | { error: string } {
	const expected = entry.parentId ?? null;
	if (leafId !== entry.id) return { target: entry.id, expected, replyFrom: entry };
	if (expected === null) return { error: REWIND_ERRORS.nothingBefore };
	return { target: expected, expected, replyFrom: entry };
}

/**
 * `navigate`: to the version's newest leaf. pi cannot show a user message with no reply as the leaf (it leaves its
 * parent), so then the reply carries that message as `rewind`'s does.
 */
export function navigateMove(leaf: Entry): TreeMove {
	if (!isUserEntry(leaf)) return { target: leaf.id, expected: leaf.id };
	return { target: leaf.id, expected: leaf.parentId ?? null, replyFrom: leaf };
}

export type ReplyImage = { data: string; mimeType: string };
export type MessageReply = { text: string; images: ReplyImage[]; imagesOmitted: number; attachmentsOmitted?: number };

/** The first `max` characters, without splitting a surrogate pair. */
export function cutText(text: string, max: number): string {
	if (text.length <= max) return text;
	const code = text.charCodeAt(max - 1);
	return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const validBase64 = (s: string) => s.length > 0 && s.length % 4 === 0 && BASE64.test(s);

/**
 * `rewind`/`fork` reply data from a user message: its text (at most 100 000 characters) and its images in order,
 * at most 20 and while their total base64 stays within 6 MiB; the rest (and any image the hub would not keep or
 * whose base64 is malformed) are counted, up to 999.
 */
export function messageReply(message: Any, maxImageChars = REWIND_IMAGES_MAX, stripAttachments = false): MessageReply {
	const images: ReplyImage[] = [];
	let omitted = 0;
	let total = 0;
	let full = false;
	for (const b of Array.isArray(message?.content) ? message.content : []) {
		if (b?.type !== "image") continue;
		const ok = typeof b.data === "string" && REWIND_IMAGE_TYPES.has(b.mimeType) && validBase64(b.data);
		if (full || !ok || images.length >= REWIND_IMAGES_COUNT_MAX || total + b.data.length > maxImageChars) {
			if (ok) full = true;
			omitted++;
			continue;
		}
		total += b.data.length;
		images.push({ data: b.data, mimeType: b.mimeType });
	}
	const content = contentText(message?.content);
	const projected = stripAttachments ? projectAttachments(content, Infinity) : undefined;
	return { text: cutText(projected?.text ?? content, REWIND_TEXT_MAX), images, imagesOmitted: Math.min(omitted, IMAGES_OMITTED_MAX),
		...(projected?.files.length && { attachmentsOmitted: Math.min(projected.files.length, IMAGES_OMITTED_MAX) }) };
}

/** Children of every entry id (`null` for roots), in file order: the last one is the newest. */
export function childrenIndex(entries: Entry[]): Map<string | null, Entry[]> {
	const index = new Map<string | null, Entry[]>();
	for (const e of entries) {
		if (!e?.id) continue;
		const key = e.parentId ?? null;
		const list = index.get(key);
		if (list) list.push(e);
		else index.set(key, [e]);
	}
	return index;
}

/** Each entry's place in the file. */
export const filePositions = (entries: Entry[]): Map<string, number> => new Map(entries.map((e, i) => [e?.id, i]));

/** The newest leaf under `root` (§16.2): the entry written last within its subtree (`root` itself when it has none). */
export function newestLeaf(root: Entry, children: Map<string | null, Entry[]>, position: Map<string, number>): Entry {
	let newest = root;
	const stack = [root];
	for (let e = stack.pop(); e; e = stack.pop()) {
		if ((position.get(e.id) ?? -1) > (position.get(newest.id) ?? -1)) newest = e;
		for (const child of children.get(e.id) ?? []) stack.push(child);
	}
	return newest;
}

/** User and assistant messages after `root` on the path to `leaf`, at most VERSION_MESSAGES_MAX. */
function messagesBelow(root: Entry, leaf: Entry, byId: Map<string, Entry>): number {
	let n = 0;
	for (let e: Entry | undefined = leaf; e && e.id !== root.id; e = e.parentId ? byId.get(e.parentId) : undefined) {
		const role = e.type === "message" ? e.message?.role : undefined;
		if (role === "user" || role === "assistant") n++;
	}
	return Math.min(n, VERSION_MESSAGES_MAX);
}

/**
 * Which user messages are versions of each other (§16.1): those with the same anchor, the nearest ancestor that is
 * a message other than a system one, or `null` at the start of the session. pi writes a system message entry before
 * a user message whenever the system prompt changed since the last turn (and after going back the next prompt gets
 * its own), and model or thinking changes, labels, custom, compaction and branch-summary entries can sit there too,
 * so versions rarely share their direct parent. A parent missing from the file is its own anchor.
 */
export type VersionIndex = {
	anchorOf(entry: Entry): string | null;
	/** User messages per anchor, in file order. */
	users: Map<string | null, Entry[]>;
};

const isAnchorEntry = (e: Entry): boolean => e.type === "message" && e.message?.role !== "system";

export function versionIndex(entries: Entry[]): VersionIndex {
	const byId = new Map<string, Entry>();
	for (const e of entries) if (e?.id) byId.set(e.id, e);
	// The anchor of each entry walked through (not an anchor itself), so a long run of them is walked once.
	const below = new Map<string, string | null>();
	const anchorOf = (entry: Entry): string | null => {
		const walked: string[] = [];
		let anchor: string | null = null;
		for (let id = entry.parentId ?? null, steps = 0; id !== null && steps <= byId.size; steps++) {
			const e = byId.get(id);
			if (!e || isAnchorEntry(e)) {
				anchor = id;
				break;
			}
			if (below.has(id)) {
				anchor = below.get(id)!;
				break;
			}
			walked.push(id);
			id = e.parentId ?? null;
		}
		for (const id of walked) below.set(id, anchor);
		return anchor;
	};
	const users = new Map<string | null, Entry[]>();
	for (const e of entries) {
		if (!e?.id || !isUserEntry(e)) continue;
		const key = anchorOf(e);
		const list = users.get(key);
		if (list) list.push(e);
		else users.set(key, [e]);
	}
	return { anchorOf, users };
}

/**
 * The rows `versions` lists for `shown` (the version on the current branch), and the only ones `navigate` accepts:
 * that one plus the newest other user messages with the same anchor, 20 in all, oldest first.
 */
export function versionRows(shown: Entry, versions: VersionIndex): Entry[] {
	const all = versions.users.get(versions.anchorOf(shown)) ?? [shown];
	const others = all.filter((e) => e.id !== shown.id).slice(-(VERSIONS_MAX - 1));
	const keep = new Set([shown.id, ...others.map((e) => e.id)]);
	return all.filter((e) => keep.has(e.id));
}

/** A version's `ts`: the message's time when it is a non-negative integer, else the entry's own time, else 0. */
function versionTs(e: Entry): number {
	const ts = e.message?.timestamp;
	if (Number.isSafeInteger(ts) && ts >= 0) return ts;
	const own = e.timestamp ? Date.parse(e.timestamp) : NaN;
	return Number.isSafeInteger(own) && own >= 0 ? own : 0;
}

export type Version = { entryId: string; text: string; ts: number; current: boolean; messages: number };

/** `versions` (§16.2) for `entry`, the version on the current branch. */
export function listVersions(entry: Entry, entries: Entry[]): Version[] {
	const children = childrenIndex(entries);
	const position = filePositions(entries);
	const byId = new Map(entries.map((e) => [e?.id, e]));
	return versionRows(entry, versionIndex(entries)).map((e) => ({
		entryId: e.id,
		text: cutText(contentText(e.message.content), VERSION_TEXT_MAX),
		ts: versionTs(e),
		current: e.id === entry.id,
		messages: messagesBelow(e, newestLeaf(e, children, position), byId),
	}));
}

/** `alt` of each user entry with other versions (§16.1): the other user messages with the same anchor, 1 to 99. */
export function altCounts(entries: Entry[]): Map<string, number> {
	const alts = new Map<string, number>();
	for (const list of versionIndex(entries).users.values()) {
		if (list.length < 2) continue;
		for (const e of list) alts.set(e.id, Math.min(ALT_MAX, list.length - 1));
	}
	return alts;
}

// ---------- the hidden command ----------

export type TreeArgs = { op: TreeOp; seq: number; entryId: string };

/** `<token> <op> <seq> <entryId>` with this process's token, else undefined (the command then does nothing). */
export function parseTreeArgs(args: string, token: string): TreeArgs | undefined {
	const parts = String(args ?? "").trim().split(/\s+/);
	if (parts.length !== 4 || !token || parts[0] !== token) return undefined;
	const [, op, seq, entryId] = parts;
	if ((op !== "rewind" && op !== "fork" && op !== "navigate" && op !== "clone") || !/^\d{1,15}$/.test(seq) || !ENTRY_ID.test(entryId)) return undefined;
	return { op, seq: Number(seq), entryId };
}

/** `name`: the invocation name pi gave this extension's command (`treeInvocationName`). */
export const treeCommandText = (name: string, token: string, a: TreeArgs) => `/${name} ${token} ${a.op} ${a.seq} ${a.entryId}`;

export type CommandListing = { name?: unknown; source?: unknown; sourceInfo?: { path?: unknown } };

/**
 * The invocation name pi gave this extension's hidden command, from `pi.getCommands()`. When another extension
 * registers the same name pi renames both (`rc-tree:1`, `rc-tree:2`); then the one whose source file is
 * `ownFile` (`samePath` compares) is ours. Undefined when it cannot be told: the operation is then refused.
 */
export function treeInvocationName(commands: CommandListing[], ownFile: string, samePath: (a: string, b: string) => boolean): string | undefined {
	const mine = new RegExp(`^${TREE_COMMAND}(?::\\d+)?$`);
	const found = (commands ?? []).filter((c) => c?.source === "extension" && typeof c.name === "string" && mine.test(c.name));
	if (found.length === 1 && found[0].name === TREE_COMMAND) return TREE_COMMAND;
	const own = found.filter((c) => typeof c.sourceInfo?.path === "string" && samePath(c.sourceInfo.path, ownFile));
	return own.length === 1 ? (own[0].name as string) : undefined;
}

/** Text that would reach this extension's hidden command under any of its names; the `input` hook swallows it. */
export const isTreeCommandText = (text: unknown): boolean => new RegExp(`^\\s*/${TREE_COMMAND}(?::\\d+)?(?:\\s|$)`, "i").test(String(text ?? ""));

// ---------- origin (§16.1) ----------

export const ORIGIN_ENTRY = "rc-origin";
export type Origin = { sessionId: string; entryId?: string };
/** The `rc-origin` entry's data: the origin and the session it was written in (pi copies entries into a fork). */
export type OriginRecord = Origin & { forSession: string };

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export function validOrigin(v: Any): Origin | undefined {
	if (!v || typeof v.sessionId !== "string" || !SESSION_ID.test(v.sessionId)) return undefined;
	if (v.entryId === undefined || v.entryId === null) return { sessionId: v.sessionId };
	return typeof v.entryId === "string" && ENTRY_ID.test(v.entryId) ? { sessionId: v.sessionId, entryId: v.entryId } : undefined;
}

/** The newest valid `rc-origin` entry written for `sessionId`; one copied from another session is ignored. */
export function recordedOrigin(entries: Entry[], sessionId: string): Origin | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e?.type !== "custom" || e.customType !== ORIGIN_ENTRY || e.data?.forSession !== sessionId) continue;
		const o = validOrigin(e.data);
		if (o) return o;
	}
	return undefined;
}

/** The session id in a session file's header line, or undefined. */
export function headerSessionId(line: string | undefined): string | undefined {
	if (!line) return undefined;
	try {
		const h = JSON.parse(line);
		return h?.type === "session" && typeof h.id === "string" && SESSION_ID.test(h.id) ? h.id : undefined;
	} catch {
		return undefined;
	}
}

export const HEADER_MAX_BYTES = 16 * 1024;

/** First line of a regular file, reading at most `max` bytes; undefined on any failure (never blocks on a FIFO). */
export function readFirstLine(file: string, max = HEADER_MAX_BYTES): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(file, C.O_RDONLY | C.O_NONBLOCK);
		if (!fstatSync(fd).isFile()) return undefined;
		const buf = Buffer.alloc(max);
		const n = readSync(fd, buf, 0, max, 0);
		const nl = buf.subarray(0, n).indexOf(0x0a);
		return nl < 0 ? undefined : buf.subarray(0, nl).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) try { closeSync(fd); } catch {}
	}
}

/**
 * `auth.session.parent`: the origin recorded for this session, else (a session pi forked before this feature, or
 * whose own record is missing) the source's id alone, read from the header of pi's `parentSession` file; else
 * nothing.
 */
export function sessionOrigin(entries: Entry[], sessionId: string, parentSession: string | undefined, readLine: (file: string) => string | undefined = readFirstLine): Origin | undefined {
	const recorded = recordedOrigin(entries, sessionId);
	if (recorded) return recorded;
	if (typeof parentSession !== "string" || !parentSession) return undefined;
	const id = headerSessionId(readLine(parentSession));
	return id ? { sessionId: id } : undefined;
}
