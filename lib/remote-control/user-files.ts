// User message images (DESIGN.md §17): project headers only; read from pi's current session branch.
import { createHash } from "node:crypto";
import { validFileChunk } from "./files.ts";
import type { Item } from "./items.ts";
import { IMAGE_EXTENSIONS, MAX_IMAGES, ImageDecodeCache, type ImageBlock, type StoredImage, sniffStoredImage } from "./stored-images.ts";

const ID = /^m[0-9a-f]{32}$/;
type UserFileBinding = Pick<StoredImage, "size" | "type"> & { entryId: string; block: WeakRef<ImageBlock> };
function* firstImages(content: unknown): Generator<ImageBlock> {
	if (!Array.isArray(content)) return;
	let count = 0;
	for (const block of content) {
		if (block?.type !== "image") continue;
		yield block;
		if (++count === MAX_IMAGES) return;
	}
}

function* projectImages(entryId: string, content: unknown): Generator<{ file: StoredImage; block: ImageBlock }> {
	let prefix: string | undefined;
	let position = 0;
	for (const block of firstImages(content)) {
		position++;
		const header = sniffStoredImage(block);
		if (!header) continue;
		// Pi's persisted entry id is shared by live and resumed snapshots. The last byte identifies the
		// block's image ordinal, so the reader can find it without decoding or re-projecting other images.
		prefix ??= `m${createHash("sha256").update(entryId).digest("hex").slice(0, 30)}`;
		const id = `${prefix}${position.toString(16).padStart(2, "0")}`;
		yield { file: { id, name: `image-${position}.${IMAGE_EXTENSIONS[header.type]}`, ...header }, block };
	}
}

function isUserEntry(entry: any): boolean {
	return entry?.type === "message" && entry.message?.role === "user";
}

export class UserFiles {
	// Bindings outlive snapshot cuts on this connection, but must not keep old image blocks alive.
	// null marks an ambiguous id, which is never announced or read again on this connection.
	private bindings = new Map<string, UserFileBinding | null>();
	private announced = new Set<string>();
	private cache: ImageDecodeCache;

	constructor(cache: ImageDecodeCache) { this.cache = cache; }

	private markAmbiguous(id: string): void {
		this.bindings.set(id, null);
		this.announced.delete(id);
		this.cache.drop(id);
	}

	private markDuplicateEntries(duplicates: ReadonlySet<string>): void {
		if (!duplicates.size) return;
		for (const [id, ref] of this.bindings) if (ref && duplicates.has(ref.entryId)) this.markAmbiguous(id);
	}

	/** Check entry ids on the whole branch, but sniff images only for the items passed in. */
	project(items: Item[], branch: any[]): Map<string, UserFileBinding> {
		const content = new Map<string, unknown>();
		const duplicates = new Set<string>();
		for (const entry of branch) if (isUserEntry(entry)) {
			if (content.has(entry.id)) duplicates.add(entry.id);
			else content.set(entry.id, entry.message.content);
		}
		this.markDuplicateEntries(duplicates);
		const projected = new Map<string, UserFileBinding>();
		const collisions = new Set<string>();
		for (const item of items) {
			if (item.k !== "user" || !item.images || duplicates.has(item.id)) continue;
			const files: StoredImage[] = [];
			for (const { file, block } of projectImages(item.id, content.get(item.id))) {
				const { id, size, type } = file;
				const ref = this.bindings.get(id);
				if (ref === null || collisions.has(id)) continue;
				const conflictsWithBinding = ref && (ref.entryId !== item.id || ref.block.deref() !== block);
				if (conflictsWithBinding || projected.has(id)) {
					if (conflictsWithBinding) this.markAmbiguous(id);
					collisions.add(id);
					projected.delete(id);
					continue;
				}
				files.push(file);
				projected.set(id, ref ?? { entryId: item.id, block: new WeakRef(block), size, type });
			}
			if (files.length) item.files = files;
		}
		if (collisions.size) for (const item of items) {
			if (item.k !== "user" || !Array.isArray(item.files)) continue;
			const files = item.files.filter(file => !collisions.has(file.id));
			if (files.length) item.files = files;
			else delete item.files;
		}
		return projected;
	}

	/** Authorize only headers in a successfully sent frame (after both snapshot cuts). */
	announce(items: Item[], projected: ReadonlyMap<string, UserFileBinding>, replace = false): void {
		if (replace) {
			this.announced.clear();
			this.cache.clear();
		}
		for (const item of items) {
			if (item.k !== "user" || !Array.isArray(item.files)) continue;
			for (const { id } of item.files) {
				const ref = projected.get(id);
				if (!ref || this.bindings.get(id) === null) continue;
				if (!this.bindings.has(id)) this.bindings.set(id, ref);
				this.announced.add(id);
			}
		}
	}

	read(branch: () => any[], cmd: any): { b64: string } {
		const { file, offset, length } = cmd;
		const ref = typeof file === "string" && ID.test(file) ? this.bindings.get(file) : undefined;
		if (ref === null) throw new Error("gone");
		if (!ref || !this.announced.has(file) || !validFileChunk(offset, length) || offset > ref.size - length)
			throw new Error("bad_request");

		let data: unknown;
		try {
			let entry: any;
			for (const candidate of branch()) {
				if (candidate?.id !== ref.entryId || !isUserEntry(candidate)) continue;
				if (entry) {
					this.markDuplicateEntries(new Set([ref.entryId]));
					throw new Error("gone");
				}
				entry = candidate;
			}
			let position = parseInt(file.slice(-2), 16);
			for (const block of firstImages(entry?.message.content)) {
				if (--position !== 0) continue;
				if (ref.block.deref() !== block) {
					this.markAmbiguous(file);
					throw new Error("gone");
				}
				data = block.data;
				break;
			}
		} catch { throw new Error("gone"); }
		return this.cache.read(file, data, ref, offset, length);
	}
}
