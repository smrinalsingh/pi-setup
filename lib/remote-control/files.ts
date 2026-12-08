// Owner-facing files (§15): a private, machine-wide store. The hub only knows branch-announced ids.
import { isUtf8 } from "node:buffer";
import { randomBytes } from "node:crypto";
import { constants as C, type Stats } from "node:fs";
import { type FileHandle, lstat, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

export const FILE_MAX = 32 * 1024 * 1024;
export const STORE_MAX = 512 * 1024 * 1024;
export const STORE_AGE = 30 * 24 * 60 * 60 * 1000;
export const READ_MAX = 262144;
export const FILE_TYPE_SAMPLE = 64 * 1024;
const ID = /^f[0-9a-f]{32}$/;
const unsafeName = /[\\/\p{Cc}\p{Cs}\u2028\u2029]/gu;
export type SentFile = { id: string; name: string; size: number; type: string; caption?: string; width?: number; height?: number };

export function validFileChunk(offset: unknown, length: unknown): boolean {
	return typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 &&
		typeof length === "number" && Number.isSafeInteger(length) && length >= 1 && length <= READ_MAX;
}

export function fileName(name: string): string {
	return [...name.replace(unsafeName, "_").replace(/\p{Cf}/gu, "")].slice(0, 255).join("") || "file";
}
export function fileSizeLabel(size: number): string {
	return size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${Math.round(size / 1024)} KB` : `${+(size / 1024 ** 2).toFixed(1)} MB`;
}
export function sentFileText(file: SentFile, filesAttached: boolean): string {
	const label = `${file.name} (${fileSizeLabel(file.size)})`;
	return filesAttached ? `Sent ${label} to the user.` : `Saved ${label}; the user will see it when this session is attached to Pi Remote.`;
}

export function fileResultRow(result: any, path: unknown, isError: boolean): string {
	const oneLine = (s: string) => s.replace(/[\p{Cc}\u2028\u2029]/gu, " ");
	const file = sentFile("send_file", result, isError);
	if (!file || typeof path !== "string") {
		const content = result?.content;
		const text = Array.isArray(content) ? content.find(b => b?.type === "text" && typeof b.text === "string")?.text : undefined;
		return oneLine(text ?? "File could not be sent.");
	}
	return `sent file: ${oneLine(path)} (${fileSizeLabel(file.size)})`;
}

const extensions: Record<string, string> = {
	png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", svg: "image/svg+xml",
	pdf: "application/pdf", mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg",
	aac: "audio/aac", m4a: "audio/mp4", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", weba: "audio/webm", ogv: "video/ogg",
	avi: "video/x-msvideo", mov: "video/quicktime", txt: "text/plain", log: "text/plain", md: "text/markdown", markdown: "text/markdown", csv: "text/csv", html: "text/html",
	htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript", json: "application/json", xml: "application/xml",
	yml: "application/yaml", yaml: "application/yaml",
};
const has = (b: Buffer, pos: number, s: string) => b.toString("latin1", pos, pos + s.length) === s;

/** Header includes up to three lookahead bytes, only to finish a UTF-8 code point straddling the sample edge. */
export function detectFileType(b: Buffer, name: string, fileSize = b.length): string {
	const ext = extname(name).slice(1).toLowerCase();
	if (has(b, 0, "\x89PNG\r\n\x1a\n")) return "image/png";
	if (has(b, 0, "\xff\xd8\xff")) return "image/jpeg";
	if (has(b, 0, "GIF87a") || has(b, 0, "GIF89a")) return "image/gif";
	if (has(b, 0, "BM") && b.length >= 18) {
		const dib = b.readUInt32LE(14), size = b.readUInt32LE(2);
		const byExt = Object.hasOwn(extensions, ext) ? extensions[ext] : "";
		const text = byExt.startsWith("text/") || ["application/json", "application/xml", "application/yaml", "image/svg+xml"].includes(byExt);
		if (!text && [12, 16, 40, 52, 56, 64, 108, 124].includes(dib) && size >= 14 + dib && size <= fileSize) return "image/bmp";
	}
	if (has(b, 0, "%PDF-")) return "application/pdf";
	if (has(b, 0, "RIFF")) {
		if (has(b, 8, "WEBP")) return "image/webp";
		if (has(b, 8, "WAVE")) return "audio/wav";
		if (has(b, 8, "AVI ")) return "video/x-msvideo";
	}
	if (has(b, 0, "OggS")) return b.subarray(0, FILE_TYPE_SAMPLE).includes("theora") || ext === "ogv" ? "video/ogg" : "audio/ogg";
	if (has(b, 0, "fLaC")) return "audio/flac";
	if (has(b, 0, "ID3")) return "audio/mpeg";
	if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return "audio/aac";
	if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 6) !== 0) return "audio/mpeg";
	if (has(b, 4, "ftyp")) {
		if (has(b, 8, "M4A ") || ext === "m4a") return "audio/mp4";
		return has(b, 8, "qt  ") ? "video/quicktime" : "video/mp4";
	}
	if (has(b, 0, "\x1a\x45\xdf\xa3") && b.subarray(0, 4096).includes("webm")) return ext === "weba" ? "audio/webm" : "video/webm";
	if (Object.hasOwn(extensions, ext)) return extensions[ext];
	let end = Math.min(FILE_TYPE_SAMPLE, b.length);
	if (end < b.length) {
		let i = end - 1;
		while (i > end - 4 && (b[i] & 0xc0) === 0x80) i--;
		const lead = b[i], width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
		end = Math.max(end, i + width);
	}
	const prefix = b.subarray(0, end);
	return !prefix.includes(0) && isUtf8(prefix) ? "text/plain" : "application/octet-stream";
}

const dimension = (n: unknown): n is number => Number.isInteger(n) && Number(n) >= 1 && Number(n) <= 65535;
const dims = (width: number, height: number) => dimension(width) && dimension(height) ? { width, height } : {};
/** Never scan past the captured header (including when a JPEG has a large metadata segment). */
export function imageDimensions(b: Buffer, type: string): { width?: number; height?: number } {
	if (type === "image/png" && has(b, 0, "\x89PNG\r\n\x1a\n") && has(b, 12, "IHDR") && b.length >= 24)
		return dims(b.readUInt32BE(16), b.readUInt32BE(20));
	if (type === "image/gif" && (has(b, 0, "GIF87a") || has(b, 0, "GIF89a")) && b.length >= 10)
		return dims(b.readUInt16LE(6), b.readUInt16LE(8));
	if (type === "image/jpeg" && has(b, 0, "\xff\xd8")) {
		let i = 2;
		while (i < b.length && b[i] === 0xff) {
			while (b[i] === 0xff) i++;
			const marker = b[i++];
			if (marker === 0xda || marker === 0xd9 || i + 2 > b.length) break;
			if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
			const len = b.readUInt16BE(i);
			if (len < 2) break;
			if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && len >= 8 && i + 7 <= b.length)
				return dims(b.readUInt16BE(i + 5), b.readUInt16BE(i + 3));
			i += len;
		}
	}
	if (type === "image/webp" && has(b, 0, "RIFF") && has(b, 8, "WEBP")) {
		if (has(b, 12, "VP8X") && b.length >= 30) return dims(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
		if (has(b, 12, "VP8 ") && has(b, 23, "\x9d\x01\x2a") && b.length >= 30) return dims(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
		if (has(b, 12, "VP8L") && b[20] === 0x2f && b.length >= 25) {
			const bits = b.readUInt32LE(21);
			return dims(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
		}
	}
	return {};
}

/** Whitelist fields: a result may be restored from an old or malformed session. Never project arbitrary details. */
export function sentFile(toolName: unknown, result: any, isError = result?.isError): SentFile | undefined {
	const f = result?.details?.file;
	if (toolName !== "send_file" || isError || !f || typeof f.id !== "string" || !ID.test(f.id) || typeof f.name !== "string" ||
		!f.name || f.name.length > 510 || [...f.name].length > 255 || !Number.isSafeInteger(f.size) || f.size < 1 || f.size > FILE_MAX ||
		typeof f.type !== "string" || !f.type || f.type.length > 127 || (f.caption !== undefined && (typeof f.caption !== "string" || f.caption.length > 1000 || [...f.caption].length > 500)) ||
		(f.width !== undefined && !dimension(f.width)) || (f.height !== undefined && !dimension(f.height))) return undefined;
	const { id, name, size, type, caption, width, height } = f;
	return { id, name: fileName(name), size, type, ...(caption !== undefined && { caption }), ...(width !== undefined && { width }), ...(height !== undefined && { height }) };
}

// Open the store itself without following a symlink and pin it for all child operations. In particular a
// replacement of remote-control-files while pruning cannot redirect an unlink to a different directory.
async function withStore<T>(agentDir: string, create: boolean, fn: (root: string) => Promise<T>): Promise<T> {
	if (process.platform === "win32" || !C.O_DIRECTORY || !C.O_NOFOLLOW || !C.O_NONBLOCK) throw new Error("Private file store unavailable");
	const dir = join(agentDir, "remote-control-files");
	if (create) await mkdir(dir, { mode: 0o700 }).catch(err => { if (err.code !== "EEXIST") throw err; });
	const handle = await open(dir, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
	try {
		if (create) await handle.chmod(0o700);
		return await fn(join(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd", String(handle.fd)));
	} finally { await handle.close(); }
}

const pendingName = /^\.(f[0-9a-f]{32})\.(\d{1,8})\.tmp$/;
async function entryStat(root: string, name: string): Promise<Stats | undefined> {
	try { return await lstat(join(root, name)); }
	catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}
// Every concurrent sender reserves its whole size in its exclusive temp name *before* scanning. A
// rename observed mid-scan still counts the same reservation, not zero bytes or a second copy.
async function reservations(root: string, names: string[], cutoff: number) {
	const reserved = new Set<string>(), stale: string[] = [];
	let total = 0;
	for (const name of names) {
		const m = pendingName.exec(name);
		if (!m) continue;
		const s = await entryStat(root, name);
		if (s && !s.isFile()) continue;
		if (s && s.mtimeMs < cutoff) { stale.push(name); continue; }
		reserved.add(m[1]);
		total += Number(m[2]);
		if (total > STORE_MAX) throw new Error("File store is busy; try sending again.");
	}
	return { total, reserved, stale };
}

async function prune(root: string, signal?: AbortSignal): Promise<void> {
	const names = await readdir(root), cutoff = Date.now() - STORE_AGE;
	const pending = await reservations(root, names, cutoff);
	const copies: { name: string; size: number; used: number }[] = [];
	let total = pending.total;
	for (const name of names) {
		if (!ID.test(name) || pending.reserved.has(name)) continue;
		const s = await entryStat(root, name);
		if (s?.isFile()) { copies.push({ name, size: s.size, used: s.mtimeMs }); total += s.size; }
	}
	copies.sort((a, b) => a.used - b.used || a.name.localeCompare(b.name));
	// Once eviction starts, finish publication rather than cancel with a committed copy already gone.
	signal?.throwIfAborted();
	for (const name of pending.stale) await remove(root, name);
	for (const copy of copies) {
		if (copy.used >= cutoff && total <= STORE_MAX) break;
		await remove(root, copy.name);
		total -= copy.size;
	}
}
async function remove(root: string, name: string) {
	await unlink(join(root, name)).catch(err => { if (err.code !== "ENOENT") throw err; });
}
export async function readExactly(fd: FileHandle, b: Buffer, offset: number) {
	for (let got = 0; got < b.length;) {
		const { bytesRead } = await fd.read(b, got, b.length - got, offset + got);
		if (!bytesRead) throw new Error("File changed size while being read.");
		got += bytesRead;
	}
}

export async function saveFile(agentDir: string, cwd: string, path: string, caption?: string, signal?: AbortSignal): Promise<SentFile> {
	if (!path || path.includes("\0")) throw new Error("Provide the path of a regular file.");
	if (caption !== undefined && [...caption].length > 500) throw new Error("Caption must be at most 500 characters.");
	const src = resolve(cwd, path);
	function check(s: Stats) {
		if (!s.isFile()) throw new Error("Not a regular file (directories and devices cannot be sent).");
		if (!s.size) throw new Error("The file is empty.");
		if (s.size > FILE_MAX) throw new Error("File exceeds 32 MiB; compress or split it before sending.");
	}
	// Check before opening a device/FIFO, then check the actual descriptor again.
	let source: FileHandle;
	try {
		check(await stat(src));
		source = await open(src, C.O_RDONLY | C.O_NONBLOCK | C.O_NOCTTY);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") throw new Error("File not found.");
		if (code === "EACCES" || code === "EPERM") throw new Error("Cannot read this file: permission denied.");
		throw err;
	}
	try {
		const s = await source.stat();
		check(s);
		const id = `f${randomBytes(16).toString("hex")}`, name = fileName(basename(path)), size = s.size;
		return await withStore(agentDir, true, async root => {
			const tmp = `.${id}.${size}.tmp`;
			signal?.throwIfAborted();
			const dest = await open(join(root, tmp), "wx", 0o600);
			try {
				await reservations(root, await readdir(root), Date.now() - STORE_AGE);
				const buf = Buffer.allocUnsafe(Math.min(READ_MAX, size));
				let type = "application/octet-stream", dimensions = {};
				for (let offset = 0; offset < size; offset += buf.length) {
					signal?.throwIfAborted();
					const chunk = buf.subarray(0, Math.min(buf.length, size - offset));
					await readExactly(source, chunk, offset);
					if (!offset) {
						const header = chunk.subarray(0, FILE_TYPE_SAMPLE + 3);
						type = detectFileType(header, name, size);
						dimensions = imageDimensions(header, type);
					}
					await dest.writeFile(chunk);
				}
				if ((await source.stat()).size !== size) throw new Error("File changed size while being copied.");
				await dest.chmod(0o600);
				await prune(root, signal);
				await rename(join(root, tmp), join(root, id));
				return { id, name, size, type, ...(caption !== undefined && { caption }), ...dimensions };
			} finally { try { await dest.close(); } finally { await remove(root, tmp); } }
		});
	} finally { await source.close(); }
}

export async function readFileChunk(agentDir: string, announced: ReadonlyMap<string, number> | undefined, cmd: any): Promise<{ b64: string }> {
	const { file, offset, length } = cmd;
	const size = typeof file === "string" && ID.test(file) ? announced?.get(file) : undefined;
	if (size === undefined || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > READ_MAX || offset > size - length)
		throw new Error("bad_request");
	try {
		return await withStore(agentDir, false, async root => {
			const path = join(root, file);
			if (!(await lstat(path)).isFile()) throw new Error("gone"); // Don't open a planted device.
			const fd = await open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY);
			try {
				const s = await fd.stat();
				if (!s.isFile() || s.size !== size || s.nlink !== 1) throw new Error("gone");
				const bytes = Buffer.allocUnsafe(length);
				await readExactly(fd, bytes, offset);
				if ((await fd.stat()).size !== size) throw new Error("gone");
				const now = new Date();
				await fd.utimes(now, now); // Explicit last use even on noatime/relatime mounts.
				return { b64: bytes.toString("base64") };
			} finally { await fd.close(); }
		});
	} catch { throw new Error("gone"); }
}
