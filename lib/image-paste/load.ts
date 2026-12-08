import { convertToPng } from "@earendil-works/pi-coding-agent";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 50_000_000;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

export interface CapturedImage {
	data: string;
	mimeType: string;
}

type ImageFailure = "invalid" | "too-large" | "too-many-pixels" | "incomplete";
type ImageType = `image/${string}` | Exclude<ImageFailure, "too-large">;
export type LoadedImage = { kind: "image"; image: CapturedImage } | { kind: ImageFailure };

function dimensions(width: number, height: number, mimeType: `image/${string}`): `image/${string}` | "too-many-pixels" {
	return width <= 0 || height <= 0 || width * height > MAX_PIXELS ? "too-many-pixels" : mimeType;
}

function pngType(bytes: Buffer): ImageType {
	if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return "incomplete";
	const type = dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20), "image/png");
	if (type !== "image/png") return type;
	let data = false;
	for (let pos = 33; pos + 12 <= bytes.length;) {
		const length = bytes.readUInt32BE(pos);
		const next = pos + length + 12;
		if (next > bytes.length) break;
		const chunk = bytes.toString("latin1", pos + 4, pos + 8);
		if (chunk === "acTL") return "invalid";
		if (chunk === "IDAT" && length > 0) data = true;
		if (chunk === "IEND") return length === 0 && data ? type : "incomplete";
		pos = next;
	}
	return "incomplete";
}

function jpegType(bytes: Buffer): ImageType {
	// Dimensions are in the Start of Frame segment, after any metadata/quantization tables.
	for (let pos = 2; pos + 4 <= bytes.length;) {
		if (bytes[pos++] !== 0xff) break;
		while (bytes[pos] === 0xff) pos++;
		const marker = bytes[pos++];
		if (marker === 0xda || marker === 0xd9 || pos + 2 > bytes.length) break;
		const length = bytes.readUInt16BE(pos);
		if (length < 2 || pos + length > bytes.length) break;
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
			return dimensions(bytes.readUInt16BE(pos + 5), bytes.readUInt16BE(pos + 3), "image/jpeg");
		}
		pos += length;
	}
	return "invalid";
}

function gifType(bytes: Buffer): ImageType {
	const mime = "image/gif";
	const screen = dimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8), mime);
	if (screen !== mime) return screen;
	const tableBytes = (flags: number) => (flags & 0x80) ? 3 * (2 << (flags & 7)) : 0;
	let pos = 13 + tableBytes(bytes[10]), foundFrame = false;
	while (pos < bytes.length) {
		const block = bytes[pos++];
		if (block === 0x3b) break; // Trailer.
		if (block === 0x21) pos++; // Skip the extension label.
		else if (block === 0x2c && pos + 9 <= bytes.length) {
			// A frame's descriptor can advertise dimensions independently of the screen.
			const frame = dimensions(bytes.readUInt16LE(pos + 4), bytes.readUInt16LE(pos + 6), mime);
			if (frame !== mime) return frame;
			foundFrame = true;
			pos += 10 + tableBytes(bytes[pos + 8]); // Descriptor, color table, LZW code size.
		} else return "invalid";
		while (pos < bytes.length) {
			const length = bytes[pos++];
			if (!length) break;
			pos += length;
		}
	}
	return foundFrame ? mime : "invalid";
}

function webpChunks(bytes: Buffer, start: number, end: number, frame = false): ImageType {
	const mime = "image/webp";
	let foundImage = false;
	for (let pos = start; pos + 8 <= end;) {
		const chunk = bytes.toString("latin1", pos, pos + 4);
		const length = bytes.readUInt32LE(pos + 4);
		const data = pos + 8, next = data + length + (length & 1);
		if (next > end) return "invalid";
		let type: ImageType = mime;
		if (chunk === "VP8X" && !frame && length >= 10) {
			type = dimensions(bytes.readUIntLE(data + 4, 3) + 1, bytes.readUIntLE(data + 7, 3) + 1, mime);
		} else if (chunk === "VP8L" && length >= 5 && bytes[data] === 0x2f) {
			const header = bytes.readUInt32LE(data + 1);
			type = dimensions((header & 0x3fff) + 1, ((header >>> 14) & 0x3fff) + 1, mime);
			foundImage = true;
		} else if (chunk === "VP8 " && length >= 10 && bytes.readUIntBE(data + 3, 3) === 0x9d012a) {
			type = dimensions(bytes.readUInt16LE(data + 6) & 0x3fff, bytes.readUInt16LE(data + 8) & 0x3fff, mime);
			foundImage = true;
		} else if (chunk === "ANMF" && !frame && length >= 16) {
			type = dimensions(bytes.readUIntLE(data + 6, 3) + 1, bytes.readUIntLE(data + 9, 3) + 1, mime);
			if (type === mime) type = webpChunks(bytes, data + 16, data + length, true);
			foundImage = true;
		}
		if (type !== mime) return type;
		pos = next;
	}
	return foundImage ? mime : "invalid";
}

// Inspect the captured bytes before encoding or decoding. Clipboard data never hits disk.
function imageType(bytes: Buffer): ImageType {
	const ascii = (start: number, end: number) => bytes.toString("latin1", start, end);
	if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return pngType(bytes);
	if (bytes.length < 12) return "invalid";
	if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegType(bytes);
	if (bytes.length >= 13 && (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a")) return gifType(bytes);
	if (bytes.length >= 20 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
		const end = bytes.readUInt32LE(4) + 8;
		return end <= bytes.length ? webpChunks(bytes, 12, end) : "invalid";
	}
	if (bytes.length >= 26 && ascii(0, 2) === "BM") {
		const offset = bytes.readUInt32LE(10), header = bytes.readUInt32LE(14);
		if (offset < 14 + header || offset >= bytes.length) return "invalid";
		const planes = header === 12 ? 22 : header >= 40 && header <= 124 ? 26 : undefined;
		if (planes !== undefined && bytes.readUInt16LE(planes) === 1 &&
			[1, 4, 8, 16, 24, 32].includes(bytes.readUInt16LE(planes + 2))) {
			return header === 12 ? dimensions(bytes.readUInt16LE(18), bytes.readUInt16LE(20), "image/bmp") :
				dimensions(bytes.readInt32LE(18), Math.abs(bytes.readInt32LE(22)), "image/bmp");
		}
	}
	return "invalid";
}

export async function loadImageBytes(bytes: Uint8Array): Promise<LoadedImage> {
	if (bytes.byteLength > MAX_IMAGE_BYTES) return { kind: "too-large" };
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const mimeType = imageType(buffer);
	if (mimeType === "invalid" || mimeType === "too-many-pixels" || mimeType === "incomplete") return { kind: mimeType };
	const data = buffer.toString("base64");
	if (mimeType !== "image/bmp") return { kind: "image", image: { data, mimeType } };
	const png = await convertToPng(data, mimeType);
	if (!png) return { kind: "invalid" };
	return Buffer.byteLength(png.data, "base64") > MAX_IMAGE_BYTES ? { kind: "too-large" } : { kind: "image", image: png };
}

/** Caller must have vetted the local path. Check the open handle and bound the actual read as well as the stat. */
export async function loadImageFile(path: string): Promise<LoadedImage> {
	try {
		if (!(await lstat(path)).isFile()) return { kind: "invalid" };
		const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		let bytes: Buffer;
		try {
			const stat = await file.stat();
			if (!stat.isFile()) return { kind: "invalid" };
			if (stat.size > MAX_IMAGE_BYTES) return { kind: "too-large" };
			const buffer = Buffer.allocUnsafe(stat.size + 1);
			let offset = 0;
			while (offset < buffer.length) {
				const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
				if (bytesRead === 0) break;
				offset += bytesRead;
			}
			if (offset > MAX_IMAGE_BYTES) return { kind: "too-large" };
			if (offset !== stat.size) return { kind: "invalid" };
			bytes = buffer.subarray(0, offset);
		} finally { await file.close(); }
		return await loadImageBytes(bytes);
	} catch { return { kind: "invalid" }; }
}
