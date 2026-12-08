import { lstatSync, readFileSync, statSync, unlinkSync, type Stats } from "node:fs";
import { dirname } from "node:path";
import { only, sessionIdOK } from "../remote-daemon/policy.mjs";
import { writePrivate } from "../remote-daemon/storage.mjs";
import { listenLocal, livePath, markerDirectory, markerPath, moveError, privateDirectory, probeSocket, sameFile } from "./takeover-local.mjs";

export type LiveSessionInfo = { sessionId: string; file: string; cwd: string; mode: string; name?: string | null };
type Options = {
	dir: string;
	session: () => LiveSessionInfo | undefined;
	conflict: (peer: { pid?: number; mode?: string }) => void;
	failed: () => void;
	move?: (session: { sessionId: string; file: string }) => Promise<(accepted: boolean) => void>;
	env?: NodeJS.ProcessEnv;
};

export class LiveSession {
	private signalled = false;
	private closed = false;
	private timer?: ReturnType<typeof setInterval>;
	private pending?: Promise<void>;
	private unlisten?: () => Promise<void>;
	private marker?: { path: string; stat: Stats };
	private noteSignal = () => { this.signalled = true; };
	marked = false;
	private opts: Options;

	constructor(opts: Options) {
		this.opts = opts;
		// TUI has already prepended its signal handler before session_start; RPC registers its
		// own handlers after startup. Get ahead of both so their quit hooks retain the marker.
		process.prependListener("SIGHUP", this.noteSignal);
		process.prependListener("SIGTERM", this.noteSignal);
	}

	async start(): Promise<void> {
		await this.check();
		// Pi emits message_end before persisting it. The poll also covers initial messages or
		// extensions which write the first entry without an event we can observe after the write.
		if (!this.closed && !this.marked && this.opts.session()?.file) {
			this.timer = setInterval(() => { void this.check(); }, 100);
			this.timer.unref();
		}
	}

	check(): Promise<void> | undefined {
		if (this.closed || this.marked || this.pending) return this.pending;
		const info = this.opts.session();
		if (!info?.file || !sessionIdOK(info.sessionId)) return;
		try { if (!statSync(info.file).isFile()) return; }
		catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.opts.failed();
			return;
		}
		clearInterval(this.timer);
		return this.pending = this.open(info).catch(() => this.opts.failed());
	}

	private async open({ sessionId, file, cwd, mode, name }: LiveSessionInfo): Promise<void> {
		const path = livePath(sessionId, this.opts.env);
		privateDirectory(dirname(dirname(path)));
		privateDirectory(dirname(path));
		const greeting = { v: 1, sessionId, pid: process.pid, mode, file };
		for (;;) {
			const peer = await probeSocket(path);
			if (this.closed) return;
			if (peer.open) {
				this.opts.conflict(peer.value ?? {});
				return;
			}
			try {
				this.unlisten = await listenLocal(path, async (request: { v?: number; t?: string }, after: (accept: (sent: boolean) => void) => void) => {
					if (this.closed || !this.marked || mode !== "tui" || !this.opts.move || !only(request, ["v", "t"]) ||
						request.v !== 1 || request.t !== "move") return { ok: false, error: "not_available" };
					try {
						after(await this.opts.move({ sessionId, file }));
						return { ok: true };
					} catch (error) { return { ok: false, error: moveError(error instanceof Error ? error.message : undefined) }; }
				}, { greeting });
				break;
			}
			catch (err) { if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err; }
		}
		if (this.closed) return;
		const dir = this.opts.dir;
		privateDirectory(markerDirectory(dir));
		const pathToMarker = markerPath(dir, sessionId);
		let bootId: string | null = null;
		try { bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { /* non-Linux */ }
		writePrivate(pathToMarker, JSON.stringify({ ...greeting, cwd, bootId, startedAt: Date.now(), ...(name ? { name } : {}) }) + "\n");
		this.marker = { path: pathToMarker, stat: lstatSync(pathToMarker) };
		this.marked = true;
	}

	removeMarker(): void {
		if (this.signalled || !this.marker) return;
		try {
			const { path, stat } = this.marker;
			if (sameFile(stat, lstatSync(path))) unlinkSync(path);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.opts.failed();
		}
		this.marker = undefined;
	}

	async close(): Promise<void> {
		this.closed = true;
		clearInterval(this.timer);
		await this.pending;
		this.removeMarker();
		await this.unlisten?.();
		process.off("SIGHUP", this.noteSignal);
		process.off("SIGTERM", this.noteSignal);
	}
}
