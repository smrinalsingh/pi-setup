import { getNativeClipboard, type NativeClipboard } from "@earendil-works/pi-tui";
import { execFile } from "node:child_process";
import { MAX_IMAGE_BYTES } from "./load.ts";
import { MAX_PASTE_PATHS } from "./paths.ts";

const CLIPBOARD_TIMEOUT_MS = 2_000;
const MAX_TYPE_LIST_BYTES = 64 * 1024;

export type ClipboardResult =
	| { kind: "files"; paths: string[] }
	| { kind: "image"; bytes: Uint8Array }
	| { kind: "text"; text: string }
	| { kind: "missing"; tool: "wl-paste" | "xclip" }
	| { kind: "empty" | "unreadable" | "timeout" | "too-large" | "too-many-files" };

type ClipboardRunner = (file: string, args: string[], signal: AbortSignal, maxBuffer: number) => Promise<Buffer>;
interface ClipboardDependencies {
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	run: ClipboardRunner;
	native: () => NativeClipboard | undefined;
	timeoutMs?: number;
}

const run: ClipboardRunner = (file, args, signal, maxBuffer) => new Promise((resolve, reject) => {
	execFile(file, args, { signal, maxBuffer, encoding: "buffer", killSignal: "SIGKILL" }, (error, stdout) => {
		if (error) reject(error);
		else resolve(stdout);
	});
});

const defaults: ClipboardDependencies = { platform: process.platform, env: process.env, run, native: getNativeClipboard };
const imageTargets = ["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/bmp", "image/x-ms-bmp"];
const textTargets = ["text/plain;charset=utf-8", "UTF8_STRING", "text/plain", "TEXT", "STRING"];
const empty = { kind: "empty" } as const;
const unreadable = { kind: "unreadable" } as const;
const tooLarge = { kind: "too-large" } as const;

function fileList(paths: string[]): ClipboardResult {
	return paths.length > MAX_PASTE_PATHS ? { kind: "too-many-files" } : paths.length ? { kind: "files", paths } : empty;
}

async function readLinux({ env, run }: ClipboardDependencies, signal: AbortSignal): Promise<ClipboardResult> {
	const wayland = !!env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland";
	if (!wayland && !env.DISPLAY) return empty;
	const tool = wayland ? "wl-paste" : "xclip";
	const xclipArgs = ["-selection", "clipboard", "-o", "-target"];
	try {
		const list = await run(tool, wayland ? ["--list-types"] : [...xclipArgs, "TARGETS"], signal, MAX_TYPE_LIST_BYTES);
		if (signal.aborted) return empty;
		const types = list.toString("utf8").split(/\r?\n/).map(type => type.trim());
		const offered = (names: string[]) => names.map(name => types.find(type => type.toLowerCase() === name.toLowerCase())).find(Boolean);
		const target = offered(["text/uri-list"]) ?? offered(imageTargets) ?? offered(textTargets);
		if (!target) return empty;
		const bytes = await run(tool, wayland ? ["--no-newline", "--type", target] : [...xclipArgs, target], signal, MAX_IMAGE_BYTES);
		if (bytes.length > MAX_IMAGE_BYTES) return tooLarge;
		const type = target.toLowerCase();
		if (type === "text/uri-list") {
			// Comments are legal in a URI list. Only the caller normalizes or reads file paths.
			const paths: string[] = [];
			for (const line of bytes.toString("utf8").matchAll(/[^\r\n]+/g)) {
				if (!/^[a-z][a-z0-9+.-]*:/i.test(line[0])) continue;
				paths.push(line[0]);
				if (paths.length > MAX_PASTE_PATHS) break;
			}
			return fileList(paths);
		}
		if (type.startsWith("image/")) return bytes.length ? { kind: "image", bytes } : empty;
		return bytes.length ? { kind: "text", text: bytes.toString(type === "string" ? "latin1" : "utf8") } : empty;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT") return { kind: "missing", tool };
		return code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? tooLarge : empty;
	}
}

async function readNative({ native }: ClipboardDependencies, signal: AbortSignal): Promise<ClipboardResult> {
	const clipboard = native();
	if (signal.aborted) return empty;
	if (!clipboard) return unreadable;
	let failed = false;
	try {
		const paths = await clipboard.getFilePaths?.();
		if (!signal.aborted && paths?.length) return fileList(paths);
	} catch { failed = true; }
	if (signal.aborted) return empty;
	try {
		const bytes = await clipboard.getImage();
		if (!signal.aborted && bytes?.length) return bytes.length > MAX_IMAGE_BYTES ? tooLarge : { kind: "image", bytes };
	} catch { failed = true; }
	if (signal.aborted) return empty;
	try {
		const text = await clipboard.getText();
		if (!signal.aborted && text) return Buffer.byteLength(text) > MAX_IMAGE_BYTES ? tooLarge : { kind: "text", text };
	} catch { failed = true; }
	return failed ? unreadable : empty;
}

export interface ClipboardRead {
	result: Promise<ClipboardResult>;
	// A native read can outlive the deadline or cancellation. Don't occupy another capture slot meanwhile.
	finished: Promise<void>;
}

/** One backend, one deadline across target listing and reading, and no retries. */
export function readClipboard(lifetime: AbortSignal, deps = defaults): ClipboardRead {
	if (lifetime.aborted) return { result: Promise.resolve(empty), finished: Promise.resolve() };
	const timeout = new AbortController();
	const signal = AbortSignal.any([timeout.signal, lifetime]);
	const timer = setTimeout(() => timeout.abort(), deps.timeoutMs ?? CLIPBOARD_TIMEOUT_MS);
	let stop: () => void;
	const stopped = new Promise<ClipboardResult>(resolve => {
		stop = () => resolve(timeout.signal.aborted ? { kind: "timeout" } : empty);
		signal.addEventListener("abort", stop, { once: true });
	});
	const read = deps.platform === "linux" ? readLinux(deps, signal) :
		deps.platform === "darwin" || deps.platform === "win32" ? readNative(deps, signal).catch(() => unreadable) : Promise.resolve(empty);
	const result = Promise.race([stopped, read]).finally(() => {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop!);
	});
	return { result, finished: read.then(() => {}) };
}
