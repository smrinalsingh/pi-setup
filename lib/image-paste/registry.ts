import type { CapturedImage } from "./load.ts";

export const IMAGE_MARKER = /\[Image ([1-9][0-9]*)\]/;
export const MAX_HELD_IMAGES = 20;
export const MAX_HELD_BYTES = 64 * 1024 * 1024;

function* markerNumbers(text: string) {
	for (const [, digits] of text.matchAll(new RegExp(IMAGE_MARKER, "g"))) yield BigInt(digits);
}

export class ImageRegistry {
	private highest = 0n;
	// Keep just the issued runs; numbers skipped for old or foreign markers were never issued.
	private issued: { first: bigint; last: bigint }[] = [];
	private bytes = 0;
	private held = new Map<bigint, CapturedImage>();

	private readonly maxImages: number;
	private readonly maxBytes: number;

	constructor(maxImages = MAX_HELD_IMAGES, maxBytes = MAX_HELD_BYTES) {
		this.maxImages = maxImages;
		this.maxBytes = maxBytes;
	}

	observe(text: string): void {
		for (const number of markerNumbers(text)) if (number > this.highest) this.highest = number;
	}

	dropHeld(): void {
		this.held.clear();
		this.bytes = 0;
	}

	/** Entire batch fits, or no numbers are issued. Count the base64 retained in memory. */
	add(images: readonly CapturedImage[]): bigint[] | undefined {
		const bytes = images.reduce((n, image) => n + image.data.length, 0);
		if (images.length > this.maxImages || bytes > this.maxBytes) return;
		if (!images.length) return [];
		while (this.held.size + images.length > this.maxImages || this.bytes + bytes > this.maxBytes) {
			const [oldest, image] = this.held.entries().next().value!;
			this.held.delete(oldest);
			this.bytes -= image.data.length;
		}
		this.bytes += bytes;
		const first = this.highest + 1n;
		const numbers = images.map(image => {
			const number = ++this.highest;
			this.held.set(number, image);
			return number;
		});
		const run = this.issued.at(-1);
		if (run && run.last + 1n === first) run.last = this.highest;
		else this.issued.push({ first, last: this.highest });
		return numbers;
	}

	private wasIssued(number: bigint): boolean {
		let left = 0, right = this.issued.length;
		while (left < right) {
			const mid = (left + right) >>> 1;
			const { first, last } = this.issued[mid];
			if (number < first) right = mid;
			else if (number > last) left = mid + 1;
			else return true;
		}
		return false;
	}

	resolve(text: string): { images: CapturedImage[]; missing: bigint[] } {
		const seen = new Set<bigint>();
		const images: CapturedImage[] = [];
		const missing: bigint[] = [];
		for (const number of markerNumbers(text)) {
			if (seen.has(number)) continue;
			seen.add(number);
			const image = this.held.get(number);
			if (image) {
				images.push(image);
				this.held.delete(number);
				this.held.set(number, image);
			} else if (this.wasIssued(number)) missing.push(number);
		}
		return { images, missing };
	}
}
