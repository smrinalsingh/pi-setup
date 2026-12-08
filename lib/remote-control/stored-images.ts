// Header projection and the connection's shared decode cache for saved `m` and `r` image blocks.
import { detectFileType, FILE_MAX, imageDimensions } from "./files.ts";
import type { Timers } from "./stream.ts";

export const IMAGE_EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" } as const;
export const MAX_IMAGES = 12;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const HEADER_CHARS = 40; // 30 bytes covers PNG, GIF and all three WebP dimension headers.
const JPEG_HEADER_CHARS = 4 * Math.floor((64 * 1024) / 3);
const CACHE_IMAGES = 4; // At most four FILE_MAX buffers (128 MiB in total).
const CACHE_IDLE_MS = 60_000;

export type StoredImage = { id: string; name: string; size: number; type: keyof typeof IMAGE_EXTENSIONS; width?: number; height?: number };
export type ImageBlock = { data?: unknown };
type ImageHeader = Omit<StoredImage, "id" | "name">;
type CachedImage = { source: string; bytes: Buffer; timer: unknown };

/** Pi stores standard base64. Use its length and padding here; validate the full encoding only on read. */
function decodedSize(data: string): number {
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	const symbols = data.length - padding;
	return symbols % 4 === 1 || (padding && data.length % 4 !== 0) ? 0 : Math.floor(symbols * 3 / 4);
}

export function sniffStoredImage({ data }: ImageBlock): ImageHeader | undefined {
	if (typeof data !== "string") return;
	const size = decodedSize(data);
	if (size < 1 || size > FILE_MAX) return;
	const encodedHeader = data.slice(0, HEADER_CHARS);
	if (!BASE64.test(encodedHeader)) return;
	const header = Buffer.from(encodedHeader, "base64");
	const detected = detectFileType(header, "");
	if (!Object.hasOwn(IMAGE_EXTENSIONS, detected)) return;
	const type = detected as StoredImage["type"];
	const dimensions = imageDimensions(type === "image/jpeg" && data.length > HEADER_CHARS
		? Buffer.from(data.slice(0, JPEG_HEADER_CHARS), "base64") : header, type);
	return { size, type, ...dimensions };
}

export class ImageDecodeCache {
	private cache = new Map<string, CachedImage>();
	private timers: Timers;

	constructor(timers: Timers) { this.timers = timers; }

	drop(id: string): void {
		const image = this.cache.get(id);
		if (image) this.timers.clearTimeout(image.timer);
		this.cache.delete(id);
	}

	clear(): void {
		for (const id of this.cache.keys()) this.drop(id);
	}

	/** Callers validate the range and find the bound image on the current branch before even a cache hit. */
	read(id: string, data: unknown, ref: Pick<StoredImage, "size" | "type">, offset: number, length: number): { b64: string } {
		if (typeof data !== "string") throw new Error("gone");
		const previous = this.cache.get(id);
		this.drop(id);
		let bytes: Buffer;
		if (previous?.source === data) bytes = previous.bytes;
		else {
			if (decodedSize(data) !== ref.size || !BASE64.test(data)) throw new Error("gone");
			if (this.cache.size >= CACHE_IMAGES) this.drop(this.cache.keys().next().value!);
			bytes = Buffer.from(data, "base64");
			if (bytes.length !== ref.size || detectFileType(bytes.subarray(0, 30), "") !== ref.type) throw new Error("gone");
		}
		const timer = this.timers.setTimeout(() => this.cache.delete(id), CACHE_IDLE_MS);
		(timer as { unref?: () => void } | undefined)?.unref?.();
		this.cache.set(id, { source: data, bytes, timer });
		return { b64: bytes.toString("base64", offset, offset + length) };
	}
}
