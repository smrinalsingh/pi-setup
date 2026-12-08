// Files touched by pi's tools (DESIGN.md §19): project persisted call/result pairs, never tool partials.
import { createHash } from "node:crypto";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { fileName, sentFile, type SentFile, validFileChunk } from "./files.ts";
import { type Item, tsOf } from "./items.ts";
import { IMAGE_EXTENSIONS, MAX_IMAGES, type ImageBlock, type ImageDecodeCache, type StoredImage, sniffStoredImage } from "./stored-images.ts";
import { displayToolPath, PATH_FILE_ID, type PathFile, readPathFile, resolveToolPath, statPathFile } from "./tool-paths.ts";

type Any = any;
export type ToolFileScope = { deviceId: string; sessionId: string; cwd: string };
export type FileToolExecution = { builtin: boolean; path?: string };
export type ToolFileBranchCursor = { leaf: Any; entry: (id: string) => Any };
type FileToolName = "read" | "write" | "edit";
type Source = FileToolName | "send_file";
type EditDiff = { text: string; cut: boolean };
export type ToolFileFields = { file?: PathFile; images?: StoredImage[]; editDiff?: EditDiff };
type CatalogEntry = { key: string; source: Source; at: number; path?: string; file: PathFile | StoredImage | SentFile };
type Catalog = { files: CatalogEntry[]; omitted: number };
type Touch = { entry: Any; call: Any; source: Source };
type PathBinding = { kind: "path"; path: string };
type ImageBinding = { kind: "image"; entryId: string; position: number; block: WeakRef<ImageBlock>; file: StoredImage };
type Binding = PathBinding | ImageBinding;
type ProjectedTouch = { fields: ToolFileFields; key: string; path?: string; sent?: SentFile; bindings: Binding[] };
type ToolFilesOptions = {
	scope: ToolFileScope;
	cache: ImageDecodeCache;
	includeSent: boolean;
	branch: () => Any[];
	branchCursor?: () => ToolFileBranchCursor | undefined;
	execution: (entry: Any) => FileToolExecution | undefined;
	builtins: () => ReadonlySet<string> | undefined;
};
export type ToolFilesProjection = {
	results: Map<string, ToolFileFields>;
	bindings: Map<string, Binding | null>;
	catalog: Catalog;
};
export const TOOL_FILE_ITEM_MAX = 128 * 1024;
const ITEM_BYTES = 6 * 1024 * 1024;
const EDIT_DIFF_BYTES = 8192;
const EDIT_DIFF_LINES = 240;
const CATALOG_BYTES = 512 * 1024;
const CATALOG_ENTRIES = 512;
const READ_IMAGE_ID = /^r[0-9a-f]{32}$/;
const FILE_TOOL_NAMES = new Set(["read", "write", "edit"]);

export function isFileToolName(name: unknown): name is FileToolName { return typeof name === "string" && FILE_TOOL_NAMES.has(name); }

function shortHash(domain: string, ...parts: string[]): string {
	return createHash("sha256").update(`pi-remote:${domain}\0`).update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function jsonAsciiBytes(value: unknown): number {
	const json = JSON.stringify(value);
	let size = json.length;
	for (let i = 0; i < json.length; i++) if (json.charCodeAt(i) >= 0x7f) size += 5;
	return size;
}

function patchCharBytes(code: number): number {
	if (code >= 0x7f) return 6;
	if (code === 34 || code === 92) return 2; // Quote and backslash.
	if (code >= 32) return 1;
	return code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
}

export function clipEditDiff(patch: string): EditDiff {
	const max = EDIT_DIFF_BYTES - jsonAsciiBytes({ text: "", cut: false });
	let bytes = 0, lines = 0, lastLineEnd = 0;
	for (let i = 0; i < patch.length; i++) {
		if (lines === EDIT_DIFF_LINES) return { text: patch.slice(0, lastLineEnd), cut: true };
		const code = patch.charCodeAt(i);
		bytes += patchCharBytes(code);
		if (bytes > max + 1) return { text: patch.slice(0, lastLineEnd), cut: true };
		if (code === 10) {
			lines++;
			// The extra byte with `cut:true` is available only when there is more patch to cut.
			if (bytes <= max || i + 1 < patch.length) lastLineEnd = i + 1;
		}
	}
	return bytes <= max ? { text: patch, cut: false } : { text: patch.slice(0, lastLineEnd), cut: true };
}

/** Join by call id, not parent id: parallel results are chained independently of their calls. */
class ToolTouchIndex {
	private calls = new Map<string, Any>();
	private results: Touch[] = [];
	private resultIds = new Set<string>();
	private duplicateIds = new Set<string>();
	private finishedCalls = new Set<string>();
	private duplicateCalls = new Set<string>();
	private joined?: Touch[];

	add(entry: Any): void {
		if (entry?.type !== "message") return;
		const m = entry.message;
		if (m?.role === "assistant" && Array.isArray(m.content)) {
			for (const call of m.content) {
				if (call?.type !== "toolCall" || typeof call.id !== "string" || !call.id) continue;
				if (this.calls.get(call.id)) this.joined = undefined;
				const eligible = !call.parentToolCallId && (isFileToolName(call.name) || call.name === "send_file");
				this.calls.set(call.id, eligible && !this.calls.has(call.id) ? call : null);
			}
		} else if (m?.role === "toolResult") {
			if (this.resultIds.has(entry.id)) {
				this.duplicateIds.add(entry.id);
				this.joined = undefined;
			}
			this.resultIds.add(entry.id);
			const call = this.calls.get(m.toolCallId);
			if (!call) return;
			if (this.finishedCalls.has(m.toolCallId)) {
				this.duplicateCalls.add(m.toolCallId);
				this.joined = undefined;
			}
			this.finishedCalls.add(m.toolCallId);
			if (!m.isError && !m.parentToolCallId && call.name === m.toolName && typeof entry.id === "string" && entry.id) {
				this.results.push({ call, entry, source: m.toolName });
				this.joined = undefined;
			}
		}
	}

	touches(): Touch[] {
		return this.joined ??= this.results.filter(({ entry, call }) => this.calls.get(call.id) &&
			!this.duplicateIds.has(entry.id) && !this.duplicateCalls.has(call.id));
	}
}

function isImageResult(result: Any): boolean {
	return Array.isArray(result.content) && result.content.some((b: Any) => b?.type === "image" ||
		(b?.type === "text" && typeof b.text === "string" && /^(?:Read image file \[image\/[a-z0-9.+-]+\]\n)?\[Image omitted:/i.test(b.text)));
}

function bindingMatches(a: Binding, b: Binding): boolean {
	if (a.kind === "path") return b.kind === "path" && a.path === b.path;
	return b.kind === "image" && a.entryId === b.entryId && a.position === b.position && a.block.deref() === b.block.deref();
}

function fieldIds(fields: ToolFileFields): string[] {
	if (fields.file) return [fields.file.id];
	return fields.images?.map(image => image.id) ?? [];
}

export function toolFileFields(block: Any): ToolFileFields {
	const { file, images, editDiff } = block;
	return { ...(file?.kind === "path" && { file }), ...(images && { images }), ...(editDiff && { editDiff }) };
}

/** Drop oldest in each field class, and drop diffs before images before paths. Leave §15 fields alone. */
export function fitToolFileItem(item: Item): void {
	if (item.k !== "assistant" || !Array.isArray(item.blocks)) return;
	const keys = ["editDiff", "images", "file"] as const;
	const rows: { block: Any; sizes: number[] }[] = [];
	let total = 0;
	for (const block of item.blocks) {
		if (block.t !== "tool") continue;
		const fields = toolFileFields(block);
		if (!Object.keys(fields).length) continue;
		const sizes = keys.map(key => fields[key] ? jsonAsciiBytes({ [key]: fields[key] }) - 1 : 0);
		rows.push({ block, sizes });
		for (const size of sizes) total += size;
	}
	if (!total) return;
	const max = Math.min(TOOL_FILE_ITEM_MAX, total - Math.max(0, jsonAsciiBytes(item) - ITEM_BYTES));
	if (total <= max) return;
	for (const [i, key] of keys.entries()) for (const { block, sizes } of rows) {
		if (!sizes[i]) continue;
		delete block[key];
		total -= sizes[i];
		if (total <= max) return;
	}
}

export class ToolFiles {
	private projected = new WeakMap<object, { call: Any; result: Any; input: unknown; touch: ProjectedTouch }>();
	// Keep prior bindings (without keeping result blocks alive) to reject conflicting image ids on this connection.
	private bindings = new Map<string, Binding | null>();
	private announcedRows = new Set<string>();
	private announcedCatalog = new Set<string>();
	private sentInCatalog = new Map<string, number>();
	private catalogWire?: string;
	private joined?: { index: ToolTouchIndex; leaf: Any; length: number };
	private projection?: { touches: Touch[]; registry: string; value: ToolFilesProjection };

	private opts: ToolFilesOptions;
	constructor(opts: ToolFilesOptions) { this.opts = opts; }

	branchChanged(): void {
		this.joined = undefined;
		this.projection = undefined;
	}

	private touches(branch?: Any[]): Touch[] {
		const joined = this.joined;
		const cursor = branch ? undefined : this.opts.branchCursor?.();
		// Pi's branch entries are immutable appends. Follow parents from the current leaf so repeated
		// fetches don't even need getBranch(); navigation or a replaced prefix rebuilds the join.
		if (joined && cursor) {
			const appended: Any[] = [];
			let entry = cursor.leaf;
			while (entry && entry !== joined.leaf) {
				appended.push(entry);
				entry = entry.parentId ? cursor.entry(entry.parentId) : undefined;
			}
			if (entry === joined.leaf) {
				for (let i = appended.length - 1; i >= 0; i--) joined.index.add(appended[i]);
				joined.leaf = cursor.leaf;
				joined.length += appended.length;
				return joined.index.touches();
			}
		}
		branch ??= this.opts.branch();
		const prefix = joined && (joined.length === 0 || branch[joined.length - 1] === joined.leaf) ? joined : undefined;
		const index = prefix?.index ?? new ToolTouchIndex();
		for (let i = prefix?.length ?? 0; i < branch.length; i++) index.add(branch[i]);
		this.joined = { index, leaf: branch.at(-1), length: branch.length };
		return index.touches();
	}

	private makeTouch({ entry, call, source }: Touch, execution?: FileToolExecution): ProjectedTouch {
		const cached = this.projected.get(entry);
		const result = entry.message;
		const input = execution ? execution.path : call.arguments?.path;
		if (cached && cached.call === call && cached.result === result && cached.input === input) return cached.touch;
		const { deviceId, sessionId, cwd } = this.opts.scope;
		const absolute = source === "send_file" ?
			(typeof input === "string" && input && !input.includes("\0") && isAbsolute(cwd) ? resolve(cwd, input) : undefined) :
			resolveToolPath(input, cwd);
		const path = absolute !== undefined ? displayToolPath(absolute, cwd) : undefined;
		const key = `g${absolute !== undefined ? shortHash("tool-file-path-group", deviceId, sessionId, absolute) : shortHash("tool-file-result-group", deviceId, sessionId, entry.id)}`;
		const fields: ToolFileFields = {}, bindings: Binding[] = [];
		const touch: ProjectedTouch = { key, path, fields, bindings };
		if (source === "send_file") touch.sent = sentFile(source, result);
		else if (source === "read" && isImageResult(result)) {
			const images: StoredImage[] = [];
			const name = absolute === undefined ? "image" : basename(absolute);
			const stem = fileName(basename(name, extname(name)));
			for (let position = 0; position < result.content.length && images.length < MAX_IMAGES; position++) {
				const block = result.content[position];
				if (block?.type !== "image") continue;
				const header = sniffStoredImage(block);
				if (!header) continue;
				const ext = IMAGE_EXTENSIONS[header.type];
				const file = { id: `r${shortHash("read-image", entry.id, String(position))}`, name: `${[...stem].slice(0, 254 - ext.length).join("")}.${ext}`, ...header };
				images.push(file);
				bindings.push({ kind: "image", entryId: entry.id, position, block: new WeakRef(block), file });
			}
			if (images.length) fields.images = images;
		} else if (absolute !== undefined) {
			fields.file = { id: `p${shortHash("tool-file-path", deviceId, sessionId, absolute)}`, name: fileName(basename(absolute)), path: path!, kind: "path" };
			bindings.push({ kind: "path", path: absolute });
		}
		if (source === "edit" && typeof result.details?.patch === "string") fields.editDiff = clipEditDiff(result.details.patch);
		this.projected.set(entry, { call, result, input, touch });
		return touch;
	}

	project(branch?: Any[]): ToolFilesProjection {
		const joined = this.touches(branch);
		const builtins = this.opts.builtins();
		const registry = [...FILE_TOOL_NAMES].filter(name => builtins?.has(name)).join(",");
		if (this.projection?.touches === joined && this.projection.registry === registry) return this.projection.value;
		const touches: { saved: Touch; projected: ProjectedTouch }[] = [];
		const bindings = new Map<string, Binding | null>();
		for (const saved of joined) {
			const execution = this.opts.execution(saved.entry);
			if (saved.source === "send_file" ? !this.opts.includeSent : !(execution?.builtin ?? builtins?.has(saved.source))) continue;
			const projected = this.makeTouch(saved, execution);
			const ids = fieldIds(projected.fields);
			for (let i = 0; i < ids.length; i++) {
				const id = ids[i], binding = projected.bindings[i];
				const previous = this.bindings.get(id), candidate = bindings.get(id);
				if (previous === null || (previous && !bindingMatches(previous, binding))) {
					this.markAmbiguous(id);
					bindings.set(id, null);
				} else if (candidate === null || (candidate && !bindingMatches(candidate, binding))) bindings.set(id, null);
				else bindings.set(id, binding);
			}
			touches.push({ saved, projected });
		}
		const results: ToolFilesProjection["results"] = new Map();
		for (const { saved, projected } of touches) {
			const fields = { ...projected.fields };
			if (fields.file && !bindings.get(fields.file.id)) delete fields.file;
			if (fields.images) {
				fields.images = fields.images.filter(image => bindings.get(image.id));
				if (!fields.images.length) delete fields.images;
			}
			if (!Object.keys(fields).length) continue;
			results.set(saved.entry.id, fields);
		}
		const files: CatalogEntry[] = [];
		const seen = new Set<string>();
		let omitted = 0, bytes = jsonAsciiBytes({ files: [], omitted: 0 });
		for (let i = touches.length - 1; i >= 0; i--) {
			const { saved, projected: { fields, sent, key, path } } = touches[i];
			for (const file of fields.images ?? (fields.file ? [fields.file] : sent ? [sent] : [])) {
				if (seen.has(file.id) || (!sent && !bindings.get(file.id))) continue;
				seen.add(file.id);
				if (files.length < CATALOG_ENTRIES && !omitted) {
					const row = { key, source: saved.source, at: tsOf(saved.entry.message, saved.entry), ...(path !== undefined && { path }), file };
					const size = jsonAsciiBytes(row) + (files.length ? 1 : 0);
					if (bytes + size <= CATALOG_BYTES) {
						files.push(row);
						bytes += size;
						continue;
					}
				}
				omitted++;
			}
		}
		while (bytes + String(omitted).length - 1 > CATALOG_BYTES) {
			bytes -= jsonAsciiBytes(files.pop()!) + (files.length ? 1 : 0);
			omitted++;
		}
		const value = { results, bindings, catalog: { files, omitted } };
		this.projection = { touches: joined, registry, value };
		return value;
	}

	private markAmbiguous(id: string): void {
		this.projection = undefined;
		this.bindings.set(id, null);
		this.announcedRows.delete(id);
		this.announcedCatalog.delete(id);
		this.opts.cache.drop(id);
	}

	/** Authorize only headers from a frame actually sent, after all row and catalog cuts. */
	private announce(id: string, bindings: ToolFilesProjection["bindings"], to: Set<string>): void {
		const ref = bindings.get(id);
		if (!ref || this.bindings.get(id) === null) return;
		this.bindings.set(id, ref);
		to.add(id);
	}

	announceFields(fields: ToolFileFields, projected: ToolFilesProjection): void {
		for (const id of fieldIds(fields)) this.announce(id, projected.bindings, this.announcedRows);
	}

	replaceRows(): void {
		this.announcedRows.clear();
		this.opts.cache.clear();
	}

	catalogChanged(catalog: Catalog): boolean { return JSON.stringify(catalog) !== this.catalogWire; }

	announceCatalog(projected: ToolFilesProjection): void {
		const { catalog, bindings } = projected;
		this.catalogWire = JSON.stringify(catalog);
		this.announcedCatalog.clear();
		this.sentInCatalog = new Map();
		for (const { file, source } of catalog.files) {
			if (source === "send_file" && "size" in file) this.sentInCatalog.set(file.id, file.size);
			else this.announce(file.id, bindings, this.announcedCatalog);
		}
	}

	private isAnnounced(id: string): boolean { return this.announcedRows.has(id) || this.announcedCatalog.has(id); }

	sentFileFromCatalog(id: string): number | undefined { return this.sentInCatalog.get(id); }

	checkSentFileOnBranch(id: string, size: number): void {
		for (const touch of this.touches()) {
			if (touch.source === "send_file" && touch.entry.message.details?.file?.id === id && sentFile(touch.source, touch.entry.message)?.size === size) return;
		}
		throw new Error("gone");
	}

	private pathFor(id: unknown): string {
		const ref = typeof id === "string" && PATH_FILE_ID.test(id) ? this.bindings.get(id) : undefined;
		if (ref === null) throw new Error("gone");
		if (ref?.kind !== "path" || typeof id !== "string") throw new Error("bad_request");
		const current = this.project().bindings.get(id);
		if (current?.kind !== "path" || current.path !== ref.path) throw new Error("gone");
		if (!this.isAnnounced(id)) throw new Error("bad_request");
		return ref.path;
	}

	async stat(id: unknown) {
		const data = await statPathFile(this.pathFor(id));
		this.pathFor(id);
		return data;
	}

	async readPath(cmd: Any): Promise<{ b64: string }> {
		const data = await readPathFile(this.pathFor(cmd.file), cmd);
		this.pathFor(cmd.file);
		return data;
	}

	readImage({ file, offset, length }: Any): { b64: string } {
		const ref = typeof file === "string" && READ_IMAGE_ID.test(file) ? this.bindings.get(file) : undefined;
		if (ref === null) throw new Error("gone");
		if (ref?.kind !== "image" || !validFileChunk(offset, length) || offset > ref.file.size - length) throw new Error("bad_request");
		const touch = this.touches().find(touch => touch.entry.id === ref.entryId && touch.source === "read" &&
			(this.opts.execution(touch.entry)?.builtin ?? this.opts.builtins()?.has("read")));
		if (!touch) throw new Error("gone");
		if (!this.isAnnounced(file)) throw new Error("bad_request");
		const block = touch.entry.message.content?.[ref.position];
		if (block?.type !== "image" || ref.block.deref() !== block) {
			this.markAmbiguous(file);
			throw new Error("gone");
		}
		return this.opts.cache.read(file, block.data, ref.file, offset, length);
	}
}
