// Files the agent reads for subagents (DESIGN.md §11.3): bounded reads, the path rule for files pi-subagents
// names, where pi-subagents keeps its runs, and whether a run's process is gone. No pi imports.
import { constants as C } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { validSubagentId } from "./subagent-links.ts";

/** `status.json` files above this are not read (real ones are well under 100 KB). */
export const STATUS_MAX_BYTES = 1024 * 1024;

/** This session's subagent session folder: the session file without `.jsonl` (§11.3); undefined without a file. */
export function sessionFolderOf(sessionFile: string | null | undefined): string | undefined {
	if (typeof sessionFile !== "string" || !sessionFile.endsWith(".jsonl")) return undefined;
	return resolve(sessionFile.slice(0, -".jsonl".length));
}

/** True when `p` (absolute) names something strictly inside `folder`, by its text. */
export function insideFolder(p: unknown, folder: string | undefined): boolean {
	if (typeof p !== "string" || !folder || !isAbsolute(p) || p.length > 4096 || p.includes("\0") || p.split(sep).includes("..")) return false;
	const rel = relative(folder, resolve(p));
	return !!rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

export type BoundedRead = { buf: Buffer; size: number; key: string; revision?: string; from: number };
export type ReadBudget = { remaining: number; exhausted?: boolean };
export const REFRESH_BYTES = 8 * STATUS_MAX_BYTES;

// Node has no openat. Pin each directory while opening the next single component via its
// descriptor. Never reopen a checked pathname. Fail closed without descriptor-relative opens.
async function openContained(path: string, signal?: AbortSignal, directory = false): Promise<FileHandle> {
	if (process.platform === "win32") throw new Error("Descriptor-relative opens unavailable");
	if (!isAbsolute(path) || path.includes("\0") || path.split(sep).includes("..")) throw new Error("Invalid file path");
	const parts = path.split(sep).filter(Boolean);
	const flags = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK | C.O_NOCTTY;
	const fdRoot = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";
	if (!parts.length || !C.O_NOFOLLOW || !C.O_DIRECTORY || !C.O_NONBLOCK) throw new Error("Unsafe file open");
	let dir = await open(sep, flags | C.O_DIRECTORY);
	try {
		for (const [i, part] of parts.entries()) {
			signal?.throwIfAborted();
			const child = join(fdRoot, String(dir.fd), part);
			if (i === parts.length - 1) return await open(child, flags | (directory ? C.O_DIRECTORY : 0));
			const next = await open(child, flags | C.O_DIRECTORY);
			await dir.close();
			dir = next;
		}
		throw new Error("Invalid file path");
	} catch (err) {
		// Only a genuinely absent config means default authority. A missing descriptor
		// filesystem must not turn an inability to inspect the policy into permission.
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			try { await stat(join(fdRoot, String(dir.fd))); } catch { throw new Error("Descriptor-relative opens unavailable"); }
		}
		throw err;
	} finally {
		await dir.close();
	}
}

async function readFileRange(path: string, max: number, from: number, whole: boolean, budget?: ReadBudget, signal?: AbortSignal): Promise<BoundedRead> {
	const fd = await openContained(path, signal);
	try {
		const st = await fd.stat();
		if (!st.isFile() || (whole && st.size > max)) throw new Error("Not a bounded regular file");
		const start = from < 0 ? Math.max(0, st.size + from) : Math.min(from, st.size);
		const len = Math.min(max, st.size - start);
		if (budget) {
			if (len > budget.remaining) { budget.exhausted = true; throw new Error("Read budget exhausted"); }
			budget.remaining -= len;
		}
		const buf = Buffer.alloc(len);
		let got = 0;
		while (got < len) {
			signal?.throwIfAborted();
			const { bytesRead } = await fd.read(buf, got, len - got, start + got);
			if (!bytesRead) break;
			got += bytesRead;
		}
		return { buf: buf.subarray(0, got), size: st.size, key: `${st.dev}:${st.ino}`, revision: `${st.mtimeMs}:${st.ctimeMs}`, from: start };
	} finally {
		await fd.close();
	}
}

export async function readBounded(path: string, max: number, from = 0, signal?: AbortSignal, budget?: ReadBudget): Promise<BoundedRead | undefined> {
	try { return await readFileRange(path, max, from, false, budget, signal); } catch { return undefined; }
}

export async function readJsonFile(path: string, max = STATUS_MAX_BYTES, budget?: ReadBudget, signal?: AbortSignal): Promise<unknown> {
	try { return JSON.parse((await readFileRange(path, max, 0, true, budget, signal)).buf.toString("utf8")); } catch { return undefined; }
}

/** The run and its control inbox must already exist as real directories before a control RPC. */
export async function controlDirectoryReady(root: string, id: string, signal: AbortSignal): Promise<boolean> {
	if (!statusFileOf(root, id)) return false;
	try { await (await openContained(join(root, id, "control"), signal, true)).close(); return true; } catch { return false; }
}

/** Non-workflow async revival requires the launch descriptor and uses its session file. */
export async function resumeFileMatches(root: string, id: string, file: string, budget: ReadBudget, signal: AbortSignal): Promise<boolean> {
	if (!statusFileOf(root, id) || !file.endsWith(".jsonl")) return false;
	try {
		const path = join(dirname(root), "async-subagent-launches", id, "recovery-descriptor.json");
		const descriptor = JSON.parse((await readFileRange(path, STATUS_MAX_BYTES, 0, true, budget, signal)).buf.toString("utf8"));
		return descriptor?.sourceRunId === id && descriptor.sessionFile === file;
	} catch { return false; }
}

export type RemoteAuthority = { stop: boolean; steer: boolean };
const AUTHORITY_ACTIONS = new Set(["discardWorktree", "destructiveCleanup", "spawnBudgetGrant", "scheduleCreate", "stopRun", "steerRun", "inspectorOpen", "projectOpen"]);
const isObject = (x: unknown) => x !== null && typeof x === "object" && !Array.isArray(x);

/** pi-subagents 0.90 snapshots extensions/subagent/config.json when its extension registers. */
async function authorityFromFile(file: string, budget?: ReadBudget, signal?: AbortSignal): Promise<RemoteAuthority> {
	try {
		const config = JSON.parse((await readFileRange(file, STATUS_MAX_BYTES, 0, true, budget, signal)).buf.toString("utf8"));
		if (!isObject(config)) throw new Error("Invalid subagent config");
		const p = config.authorityPolicy;
		if (p !== undefined) {
			if (!isObject(p)) throw new Error("Invalid authority policy");
			for (const [key, decision] of Object.entries(p)) {
				if (!AUTHORITY_ACTIONS.has(key) || (decision !== "auto" && decision !== "confirm" && decision !== "forbid")) throw new Error("Invalid authority policy");
			}
		}
		return { stop: (p?.stopRun ?? "auto") === "auto", steer: (p?.steerRun ?? "auto") === "auto" };
	} catch (err) {
		const absent = (err as NodeJS.ErrnoException).code === "ENOENT";
		return { stop: absent, steer: absent };
	}
}

export function subagentAuthority(agentDir: string): (budget?: ReadBudget, signal?: AbortSignal) => Promise<RemoteAuthority> {
	const file = resolve(agentDir, "extensions/subagent/config.json");
	const registered = authorityFromFile(file);
	return async (budget, signal) => {
		const [initial, current] = await Promise.all([registered, authorityFromFile(file, budget, signal)]);
		return { stop: initial.stop && current.stop, steer: initial.steer && current.steer };
	};
}

/**
 * pi-subagents' run folder root, computed as pi-subagents computes it (`PI_SUBAGENTS_TEMP_ROOT`, else
 * `<tmpdir>/pi-subagents-uid-<uid>`), never taken from a file. The agent only ever opens `<root>/<run id>/status.json`
 * for run ids pi-subagents says this session owns.
 */
export function subagentRunsRoot(env: Record<string, string | undefined> = process.env): string {
	const configured = env.PI_SUBAGENTS_TEMP_ROOT?.trim();
	const uid = typeof process.getuid === "function" ? `uid-${process.getuid()}` : `user-${(env.USERNAME ?? env.USER ?? "unknown").replace(/[^A-Za-z0-9._-]+/g, "-")}`;
	return join(configured ? resolve(configured) : join(tmpdir(), `pi-subagents-${uid}`), "async-subagent-runs");
}

export function statusFileOf(root: string, runId: string): string | undefined {
	return validSubagentId(runId) && runId !== "." && runId !== ".." ? join(root, runId, "status.json") : undefined;
}

/** Whether pid `pid` is still running. `EPERM` means it exists. */
export function pidAlive(pid: number, kill: (pid: number, sig: number) => void = process.kill): boolean {
	try {
		kill(pid, 0);
		return true;
	} catch (err) {
		return (err as { code?: string })?.code === "EPERM";
	}
}

/**
 * pi-subagents says a run is active but its process is gone: the recorded pid is dead, or it was recorded on
 * another boot. Runs that record no pid are never called gone.
 */
export function processGone(st: { pid?: unknown; bootId?: unknown }, currentBootId: string | undefined, alive: (pid: number) => boolean = pidAlive): boolean {
	if (typeof st.pid !== "number" || !Number.isSafeInteger(st.pid) || st.pid <= 0) return false;
	if (typeof st.bootId === "string" && currentBootId && st.bootId !== currentBootId) return true;
	return !alive(st.pid);
}
