// §19 path links use pi's lexical write/edit resolution and open only on request.
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { detectFileType, FILE_MAX, FILE_TYPE_SAMPLE, imageDimensions, readExactly, validFileChunk } from "./files.ts";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
export const PATH_FILE_ID = /^p[0-9a-f]{32}$/;
const REVISION = /^[0-9a-f]{32}$/;

/** Mirrors pi 1.8's internal resolveToCwd/resolvePath, without read's existence-based fallbacks. */
export function resolveToolPath(input: unknown, cwd: string, home = homedir(), platform = process.platform): string | undefined {
	if (typeof input !== "string" || !input || input.includes("\0")) return;
	const windows = platform === "win32";
	const path = windows ? win32 : posix;
	function normalize(value: string): string {
		if (windows && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")) {
			const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
			if (drive) value = `${drive[1].toUpperCase()}:\\${drive[2]?.replaceAll("/", "\\") ?? ""}`;
		}
		if (value === "~") return home;
		if (value.startsWith("~/") || (windows && value.startsWith("~\\"))) return path.join(home, value.slice(2));
		if (value.startsWith("file://")) return fileURLToPath(value, { windows });
		return value;
	}
	try {
		const value = normalize(input.replace(UNICODE_SPACES, " ").replace(/^@/, ""));
		const base = normalize(cwd);
		if (value.includes("\0") || base.includes("\0")) return;
		if (path.isAbsolute(value)) return path.resolve(value);
		if (path.isAbsolute(base)) return path.resolve(base, value);
	} catch { /* An unresolvable path cannot be linked. */ }
}

export function displayToolPath(absolute: string, cwd: string, home = homedir(), platform = process.platform): string {
	const path = platform === "win32" ? win32 : posix;
	const inside = (base: string) => {
		if (!path.isAbsolute(base)) return;
		const relative = path.relative(base, absolute);
		if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return relative;
	};
	const inCwd = inside(cwd), inHome = inCwd === undefined ? inside(home) : undefined;
	const label = inCwd !== undefined ? inCwd || "." : inHome !== undefined ? inHome ? `~${path.sep}${inHome}` : "~" : absolute;
	return [...label.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "")].slice(0, 1024).join("");
}

export type PathFile = { id: string; name: string; path: string; kind: "path" };
export type PathFileStat = { size: number; type: string; width?: number; height?: number; rev: string };

function revision(s: BigIntStats): string {
	return createHash("sha256").update(`pi-remote:path-revision\0${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`).digest("hex").slice(0, 32);
}

async function fileIO<T>(op: Promise<T>): Promise<T> {
	try { return await op; }
	catch { throw new Error("gone"); }
}

async function descriptorStat(fd: FileHandle): Promise<BigIntStats> {
	const s = await fileIO(fd.stat({ bigint: true }));
	if (!s.isFile()) throw new Error("gone");
	return s;
}

async function withPathFile<T>(path: string, run: (fd: FileHandle, s: BigIntStats) => Promise<T>): Promise<T> {
	// Follow symlinks, but avoid opening known special files. O_NONBLOCK protects a racing FIFO on POSIX.
	if (!(await fileIO(stat(path))).isFile()) throw new Error("gone");
	const fd = await fileIO(open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY));
	try { return await run(fd, await descriptorStat(fd)); }
	finally { await fileIO(fd.close()); }
}

function checkedSize(s: BigIntStats): number {
	if (s.size > BigInt(FILE_MAX)) throw new Error("too_large");
	return Number(s.size);
}

async function readVersion(fd: FileHandle, bytes: Buffer, offset: number, rev: string): Promise<void> {
	let short = false;
	try { await readExactly(fd, bytes, offset); }
	catch { short = true; }
	if (revision(await descriptorStat(fd)) !== rev) throw new Error("changed");
	if (short) throw new Error("gone");
}

export function statPathFile(path: string): Promise<PathFileStat> {
	return withPathFile(path, async (fd, s) => {
		const size = checkedSize(s), rev = revision(s);
		const header = Buffer.allocUnsafe(Math.min(size, FILE_TYPE_SAMPLE + 3));
		await readVersion(fd, header, 0, rev);
		const type = detectFileType(header, path, size);
		return { size, type, ...imageDimensions(header, type), rev };
	});
}

export function readPathFile(path: string, { offset, length, rev }: { offset: number; length: number; rev: string }): Promise<{ b64: string }> {
	if (typeof rev !== "string" || !REVISION.test(rev) || !validFileChunk(offset, length)) throw new Error("bad_request");
	return withPathFile(path, async (fd, s) => {
		if (revision(s) !== rev) throw new Error("changed");
		if (offset > checkedSize(s) - length) throw new Error("bad_request");
		const bytes = Buffer.allocUnsafe(length);
		await readVersion(fd, bytes, offset, rev);
		return { b64: bytes.toString("base64") };
	});
}
