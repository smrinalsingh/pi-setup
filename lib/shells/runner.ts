import { fork, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { adoptedInfo, finish, lostAdvice, orderJobs, startInfo, type JobInfo, type StartOptions, type State } from "./jobs.ts";
import { compileMatch } from "./match.ts";
import { clipText, LineBuffer, oneLine, OutputTail, PipeDecoder, type ReadOptions } from "./output.ts";
import { clock, WakeBatcher, type Clock, type WakeLimits } from "./wakes.ts";

export interface Launch {
	shell: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	prefix?: string;
}
export interface ShellView {
	list(): JobInfo[];
	/** Includes attached commands without a tool-call id and lost groups not yet verified gone. */
	holdCount(): number;
	/** Also an attached model command's output, by the id `assignId` gave it. */
	read(id: string, options?: ReadOptions): ReturnType<OutputTail["read"]> & Pick<JobInfo, "state" | "exit">;
	/** On an attached model command: ends its call as an error ending "Command stopped by the user". */
	stop(id: string): Promise<{ state: State }>;
	/** Listeners also hear attached commands start, end, get an id and be handed over. */
	subscribe(listener: () => void): () => void;
	/** Attached (foreground) top-level model `bash` calls, oldest first. Never part of `list()`. */
	foreground(): ForegroundInfo[];
	/**
	 * Listed adopted jobs that came from a top-level model `bash` call: job id to that call's toolCallId.
	 * Only for Pi Remote's `call` (§14.4); never in `list()`, so never in what the model or `/shells` shows.
	 */
	calls(): Map<string, string>;
	/** The `s<n>` id of an attached model call, assigned on first request and kept through a hand-over. */
	assignId(toolCallId: string): string;
	/** Hand an attached command over (reason "user"); for an id that already is a job, its state. */
	background(id: string): BackgroundResult;
}
export type HandOverReason = "user" | "timeout";
/** Why a hand-over was refused: the command has ended, is being stopped, the session has ended, 8 jobs run, or no log file. */
export type BackgroundRefusal = "ended" | "stopping" | "closed" | "limit" | "log";
export type BackgroundResult = { state: State } | { refused: string; code: BackgroundRefusal };
/** A foreground command pi executes, as the `bash` wrapper (bash.ts) describes it. */
export interface AttachOptions {
	/** As the model or the owner wrote it, without pi's command prefix. */
	command: string;
	/** toolCallId of a top-level model call (one with a transcript block); absent for a nested call and the owner's `!command`. */
	call?: string;
	/** "none" for `!!command`, which ends silently. */
	wake: "exit" | "none";
	/** The owner's `!command`: its exit message never starts a turn. */
	quiet?: boolean;
}
/** What the session asks of the wrapper that runs a foreground command. */
export interface ForegroundControl {
	/** The hand-over was accepted: settle the tool call or `!command` now. Pi's exec goes on. */
	release(id: string, reason: HandOverReason): void;
	/** Abort pi's exec, which kills the command's process group. "stop": Pi Remote stopped an attached call. */
	abort(why: "stop" | "kill"): void;
}
/** How pi's exec settled. */
export type ForegroundEnd = { exitCode: number | null } | { aborted: true } | { error: string };
export interface AttachedCommand {
	/** One output chunk from pi's exec. True while attached: the wrapper passes it on to pi as well. */
	data(chunk: Buffer): boolean;
	/** The wrapper is aborting pi's exec itself (Esc, a refused deadline): no hand-over from now on, and a Stop only waits. */
	aborting(): void;
	end(outcome: ForegroundEnd): void;
	background(reason: HandOverReason): BackgroundResult;
}
export interface ForegroundInfo {
	toolCallId: string;
	command: string;
	startedAt: number;
	id?: string;
	lastLine: string;
}
type HostMessage =
	| { type: "started"; pid: number }
	| { type: "failed"; error: string }
	| { type: "interrupted" | "finished"; signal: NodeJS.Signals }
	| { type: "exit"; code: number | null; signal: NodeJS.Signals | null };
interface Job {
	info: JobInfo;
	tail: OutputTail;
	file: string;
	written: number;
	done: Promise<void>;
	host?: ChildProcess;
	reason?: string;
	timer?: unknown;
	forceTimer?: unknown;
	forced?: boolean;
	lossAdvice?: string;
	/** An adopted job (a handed-over foreground command): stopping it aborts pi's exec. */
	abort?: () => void;
	quiet?: boolean;
	/** An adopted job's top-level model call (toolCallId), for `ShellView.calls`. */
	call?: string;
}
/** A foreground command while attached and, once handed over, the feed of its adopted job. */
interface Foreground {
	options: AttachOptions;
	control: ForegroundControl;
	startedAt: number;
	id?: string;
	tail: OutputTail;
	decoder: PipeDecoder;
	lines: LineBuffer;
	lastLine: string;
	stopping?: boolean;
	outcome?: ForegroundEnd;
	job?: Job;
	fd?: number;
	settled: PromiseWithResolvers<void>;
}
export interface JobIds {
	lastIssued: number;
}
const HOST = fileURLToPath(new URL("./group-host.mjs", import.meta.url));
const LOG_CAP = 64 * 1024 * 1024;
const STOP_DEADLINE = 8000;
const SHUTDOWN_DEADLINE = 10000;

function groupMayRemain(pgid: number) {
	// Node has already reaped the helper. Signal 0 delivers nothing, so even a reused
	// number is harmless here (a false positive means only "may still be running").
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export class ShellSession {
	private jobs = new Map<string, Job>();
	/** Attached foreground commands: not jobs (not listed, counted, woken or logged) until handed over. */
	private attached = new Set<Foreground>();
	private finished: string[] = [];
	// Keep unresolved groups even after their finished job record is pruned.
	private lostGroups = new Set<number>();
	private listeners = new Set<() => void>();
	private disposed = false;
	private directory?: string;
	private ids: JobIds;
	private clock: Clock;
	private logCap: number;
	readonly wakes: WakeBatcher;
	readonly view: ShellView;

	constructor(c: Clock = clock, limits?: WakeLimits, logCap = LOG_CAP, ids: JobIds = { lastIssued: 0 }) {
		this.ids = ids;
		this.clock = c;
		this.logCap = logCap;
		this.wakes = new WakeBatcher(c, limits);
		this.view = Object.freeze({
			list: () => orderJobs(Array.from(this.jobs.values(), (j) => ({ ...j.info }))),
			holdCount: () => {
				for (const pgid of this.lostGroups) if (!groupMayRemain(pgid)) this.lostGroups.delete(pgid);
				let count = this.attached.size + this.lostGroups.size;
				for (const job of this.jobs.values()) if (job.info.state === "running") count++;
				return count;
			},
			read: (id: string, opts?: ReadOptions) => {
				const f = this.attachedById(id);
				if (f) return { state: "running" as const, exit: null, ...f.tail.read(opts) };
				const j = this.job(id);
				return { state: j.info.state, exit: j.info.exit, ...j.tail.read(opts) };
			},
			stop: async (id: string) => {
				const f = this.attachedById(id);
				if (f) {
					// Already being aborted (Esc, deadline, an earlier Stop): keep that cause and wait.
					if (!f.stopping) {
						f.stopping = true;
						f.control.abort("stop");
					}
					await f.settled.promise;
					const end = f.outcome;
					const state: State = f.job ? f.job.info.state : !end || "aborted" in end ? "killed" : "error" in end || end.exitCode === null ? "failed" : "exited";
					return { state };
				}
				const j = this.job(id);
				this.stop(j, "stop");
				await j.done;
				if (j.lossAdvice) throw new Error(j.lossAdvice);
				return { state: j.info.state };
			},
			subscribe: (fn: () => void) => {
				this.listeners.add(fn);
				return () => {
					this.listeners.delete(fn);
				};
			},
			foreground: () =>
				Array.from(this.attached, (f) =>
					f.options.call === undefined
						? []
						: [{ toolCallId: f.options.call, command: oneLine(f.options.command, 200), startedAt: f.startedAt, id: f.id, lastLine: f.lastLine }],
				).flat(),
			calls: () => new Map(Array.from(this.jobs, ([id, j]) => (j.call === undefined ? [] : [[id, j.call] as const])).flat()),
			assignId: (toolCallId: string) => {
				const f = [...this.attached].find((a) => a.options.call !== undefined && a.options.call === toolCallId);
				if (!f) throw new Error(`No foreground command for tool call ${oneLine(String(toolCallId), 80)}`);
				return this.assign(f);
			},
			background: (id: string): BackgroundResult => {
				const f = this.attachedById(id);
				return f ? this.handOver(f, "user") : { state: this.job(id).info.state };
			},
		});
	}
	private attachedById(id: string) {
		for (const f of this.attached) if (f.id !== undefined && f.id === id) return f;
		return undefined;
	}
	private assign(f: Foreground) {
		if (f.id === undefined) {
			f.id = `s${++this.ids.lastIssued}`;
			this.changed();
		}
		return f.id;
	}
	/** Start of the oldest attached command (model call or `!command`), for the key hint. */
	attachedSince(): number | undefined {
		for (const f of this.attached) return f.startedAt;
		return undefined;
	}
	/** Ctrl+B and `/shells bg`: hand over every attached command, oldest first, as far as the limit allows. */
	backgroundAll() {
		const moved: string[] = [],
			refused: string[] = [];
		for (const f of [...this.attached]) {
			if (f.stopping || f.outcome) continue; // being killed or just ended: nothing to move, nothing to report
			const r = this.handOver(f, "user");
			if ("refused" in r) refused.push(r.refused);
			else if (f.id) moved.push(f.id);
		}
		return { moved, refused };
	}
	/** pi's exec for a foreground command has started; see bash.ts. Undefined once the session has ended. */
	attach(options: AttachOptions, control: ForegroundControl): AttachedCommand | undefined {
		if (this.disposed) return undefined;
		const f: Foreground = {
			options,
			control,
			startedAt: this.clock.now(),
			tail: new OutputTail(),
			decoder: new PipeDecoder(),
			lines: new LineBuffer(),
			lastLine: "",
			settled: Promise.withResolvers<void>(),
		};
		this.attached.add(f);
		this.changed();
		return {
			data: (chunk) => this.foregroundData(f, chunk),
			aborting: () => {
				f.stopping = true;
			},
			end: (outcome) => this.foregroundEnd(f, outcome),
			background: (reason) => this.handOver(f, reason),
		};
	}
	private foregroundText(f: Foreground, text: string) {
		if (!text) return;
		const rows = f.lines.write(text);
		f.tail.appendLines(rows);
		f.tail.partial(f.lines.partial);
		f.lastLine = f.lines.partial || (rows.at(-1) ?? f.lastLine);
		if (f.job) f.job.info.lastLine = f.lastLine;
	}
	private foregroundData(f: Foreground, chunk: Buffer) {
		if (f.job && f.fd !== undefined) this.log(f.job, f.fd, chunk);
		this.foregroundText(f, f.decoder.write(chunk));
		return !f.job;
	}
	private handOver(f: Foreground, reason: HandOverReason): BackgroundResult {
		if (f.job) return { state: f.job.info.state };
		if (f.outcome) return { refused: "The command has already ended", code: "ended" };
		if (f.stopping) return { refused: "The command is being stopped", code: "stopping" };
		if (this.disposed) return { refused: "Shell session ended", code: "closed" };
		const running = this.view.list().filter((j) => j.state === "running");
		if (running.length >= 8) return { refused: `8 shells already running: ${running.map((j) => `${j.id} ${j.name}`).join(", ")}`, code: "limit" };
		// The next id only provisionally: nothing tells observers until the id and the adoption are
		// committed together below, and a failed log open consumes none.
		const id = f.id ?? `s${this.ids.lastIssued + 1}`;
		let fd: number, file: string;
		try {
			this.directory ??= mkdtempSync(join(tmpdir(), `pi-shells-${process.pid}-`));
			file = join(this.directory, `${id}.log`);
			fd = openSync(file, "wx", 0o600);
		} catch (e) {
			return { refused: `Could not create the job's log: ${oneLine(String(e), 200)}`, code: "log" };
		}
		if (f.id === undefined) {
			f.id = id;
			this.ids.lastIssued++;
		}
		const info = adoptedInfo(id, f.options.command, f.options.wake, f.startedAt);
		info.lastLine = f.lastLine;
		const job: Job = {
			info,
			file,
			written: 0,
			tail: f.tail,
			done: f.settled.promise,
			abort: () => f.control.abort("kill"),
			quiet: f.options.quiet,
			call: f.options.call,
		};
		// The log starts with exactly the bytes the ring's text stands for, once: the ring (sanitised), the
		// live line in full (the ring holds back its last characters) and a UTF-8 sequence still incomplete.
		// Raw bytes follow.
		const ring = f.tail.read({ mode: "wire", cursor: 0 }).text + f.lines.held.slice(f.lines.partial.length);
		this.log(job, fd, Buffer.concat([Buffer.from(ring), f.decoder.pending()]));
		f.job = job;
		f.fd = fd;
		this.attached.delete(f);
		this.jobs.set(id, job);
		f.control.release(id, reason);
		this.changed();
		return { state: "running" };
	}
	private foregroundEnd(f: Foreground, outcome: ForegroundEnd) {
		if (f.outcome) return;
		f.outcome = outcome;
		this.foregroundText(f, f.decoder.end());
		const rows = f.lines.end();
		f.tail.appendLines(rows, false);
		f.lastLine = rows.at(-1) ?? f.lastLine;
		const job = f.job;
		if (job) job.info.lastLine = f.lastLine;
		if (!job) {
			this.attached.delete(f);
			f.settled.resolve();
			this.changed();
			return;
		}
		try {
			if (f.fd !== undefined) closeSync(f.fd);
		} catch {
			job.tail.droppedBytes++;
		}
		const now = this.clock.now();
		if (job.reason || "aborted" in outcome) finish(job.info, "killed", "SIGKILL", now);
		else if ("error" in outcome) finish(job.info, "failed", oneLine(outcome.error, 200), now);
		else if (outcome.exitCode === null) finish(job.info, "failed", "Command terminated without an exit code", now);
		else finish(job.info, "exited", outcome.exitCode, now);
		this.retire(job, job.reason);
		f.settled.resolve();
		this.changed();
	}
	private log(job: Job, fd: number, chunk: Buffer) {
		const count = Math.min(chunk.length, this.logCap - job.written);
		let kept = 0;
		try {
			while (kept < count) {
				const bytes = writeSync(fd, chunk, kept, count - kept);
				if (!bytes) break;
				kept += bytes;
			}
		} catch {
			/* a full disk is also dropped output */
		}
		job.tail.droppedBytes += chunk.length - kept;
		job.written += kept;
	}
	/** Wake, finished list and pruning for a job that has just finished. */
	private retire(job: Job, reason?: string) {
		if (this.disposed) return;
		this.wakes.ended(job.info, job.tail.read({ lines: 20 }).text, reason, job.quiet);
		this.finished.push(job.info.id);
		if (this.finished.length > 20) {
			const old = this.finished.shift()!,
				pruned = this.jobs.get(old)!;
			this.jobs.delete(old);
			this.wakes.forget(old);
			try {
				rmSync(pruned.file, { force: true });
			} catch {
				/* retried with the directory at shutdown */
			}
		}
	}
	private job(id: string) {
		const j = this.jobs.get(id);
		if (!j)
			throw new Error(`Unknown shell ${oneLine(String(id), 40)}. Valid ids: ${[...this.jobs.keys()].join(", ") || "none"}`);
		return j;
	}
	private changed() {
		for (const fn of this.listeners) {
			try {
				fn();
			} catch {
				/* an observer must not interrupt cleanup */
			}
		}
	}
	private stop(job: Job, reason: string) {
		if (job.info.state !== "running" || job.reason) return;
		job.reason = reason;
		if (reason === "stop" || reason === "shutdown") this.wakes.forget(job.info.id);
		if (job.abort) return job.abort(); // pi kills the group at once, as for Esc
		job.forceTimer = this.clock.later(() => {
			const host = job.host;
			// Only an unreaped detached child reserves this group number. Read the handle
			// here, never a number captured when the stop request was made.
			if (!host?.pid || host.exitCode !== null || host.signalCode !== null) return;
			try {
				process.kill(-host.pid, "SIGKILL");
				job.forced = true;
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code !== "ESRCH")
					process.emitWarning(`Could not kill shell group for ${job.info.id}: ${e}`);
			}
		}, STOP_DEADLINE);
		try {
			if (job.host?.connected) job.host.send({ type: "stop" }, () => {});
		} catch {
			/* IPC failure must not disarm the deadline or interrupt other jobs' shutdown. */
		}
	}
	async start(options: StartOptions, launch: Launch) {
		if (this.disposed) throw new Error("Shell session ended");
		if (process.platform === "win32") throw new Error("shell_job requires POSIX process groups");
		const running = this.view.list().filter((j) => j.state === "running");
		if (running.length >= 8) throw new Error(`8 shells already running: ${running.map((j) => `${j.id} ${j.name}`).join(", ")}`);
		const id = `s${this.ids.lastIssued + 1}`,
			info = startInfo(id, options, this.clock.now());
		const filter = options.match === undefined ? undefined : compileMatch(options.match);
		const cwd = resolve(launch.cwd, options.cwd ?? ".");
		let isDirectory = false;
		try {
			isDirectory = !!statSync(cwd, { throwIfNoEntry: false })?.isDirectory();
		} catch {
			/* inaccessible/invalid path */
		}
		if (!isDirectory) throw new Error(`cwd is not an existing directory: ${oneLine(cwd, 200)}`);
		this.directory ??= mkdtempSync(join(tmpdir(), `pi-shells-${process.pid}-`));
		const file = join(this.directory, `${id}.log`),
			fd = openSync(file, "wx", 0o600);
		const ended = Promise.withResolvers<void>(),
			started = Promise.withResolvers<number>();
		const job: Job = { info, file, written: 0, tail: new OutputTail(), done: ended.promise };
		this.ids.lastIssued++;
		this.jobs.set(id, job);
		const combined = new LineBuffer(),
			stdoutLines = info.wake === "lines" ? new LineBuffer() : undefined,
			stdout = new PipeDecoder(),
			stderr = new PipeDecoder();
		let commandPid: number | undefined,
			failure: string | undefined,
			code: number | undefined,
			commandSignal: NodeJS.Signals | undefined,
			sweepSignal: NodeJS.Signals | undefined,
			hostExit: { signal: NodeJS.Signals | null; groupPresent: boolean } | undefined,
			settled = false;
		const monitor = (rows: string[]) => {
			if (job.reason || !this.wakes.acceptsLines(id) || !rows.length) return;
			const clipped = rows.map((line) => clipText(line, 500));
			try {
				this.wakes.lines(info, filter ? filter(clipped) : clipped);
			} catch {
				this.stop(job, "match exceeded its time limit");
			}
		};
		const text = (fragment: string, pipe: PipeDecoder) => {
			if (!fragment) return;
			const rows = combined.write(fragment),
				partial = combined.partial;
			job.tail.appendLines(rows);
			job.tail.partial(partial);
			info.lastLine = partial || (rows.at(-1) ?? info.lastLine);
			if (pipe === stdout && stdoutLines && !job.reason && this.wakes.acceptsLines(id)) monitor(stdoutLines.write(fragment));
		};
		const data = (chunk: Buffer, pipe: PipeDecoder) => {
			this.log(job, fd, chunk);
			text(pipe.write(chunk), pipe);
		};
		const settle = () => {
			if (settled) return;
			settled = true;
			for (const pipe of [stdout, stderr]) text(pipe.end(), pipe);
			const rows = combined.end();
			job.tail.appendLines(rows, false);
			info.lastLine = rows.at(-1) ?? info.lastLine;
			if (stdoutLines) monitor(stdoutLines.end());
			if (job.timer !== undefined) this.clock.cancel(job.timer);
			if (job.forceTimer !== undefined) this.clock.cancel(job.forceTimer);
			const host = job.host;
			job.host = undefined;
			host?.stdout?.destroy();
			host?.stderr?.destroy();
			try {
				closeSync(fd);
			} catch {
				job.tail.droppedBytes++;
			} // deferred write error; the process still ended
			const now = this.clock.now();
			let reason = job.reason;
			// The helper announces its sweep before it makes it. Even a successful group
			// SIGKILL only guarantees delivery to *some* member. Give an expected sweep
			// the drain interval to complete before treating a positive probe as a loss.
			const expectedSweep = job.forced || sweepSignal;
			const pgid = host?.pid;
			if (pgid && hostExit?.groupPresent && (!expectedSweep || groupMayRemain(pgid))) {
				this.lostGroups.add(pgid);
				if (commandPid !== undefined) info.pid = commandPid;
				reason = job.lossAdvice = lostAdvice(info, cwd);
				finish(info, "lost", "Shell helper exited before cleanup could be confirmed", now);
			} else if (job.forced) finish(info, "killed", "SIGKILL", now);
			else if (hostExit && !sweepSignal) {
				const death = `Shell helper ended unexpectedly${hostExit.signal ? ` (${hostExit.signal})` : ""}`;
				reason ??= death;
				finish(info, "killed", hostExit.signal ?? death, now);
			} else if (failure) finish(info, "failed", failure, now);
			else if (job.reason) finish(info, "killed", sweepSignal ?? "SIGKILL", now);
			else if (commandSignal) finish(info, "killed", commandSignal, now);
			else if (code !== undefined) finish(info, "exited", code, now);
			else finish(info, "failed", "Shell host ended before reporting command exit", now);
			this.retire(job, reason);
			ended.resolve();
			started.reject(new Error(job.lossAdvice ?? `${id}: ${failure || "shell did not start"}`));
			this.changed();
		};
		try {
			// Do not inject the caller's Node preloads/inspector into the trusted group supervisor.
			const host = fork(HOST, [], {
				detached: true,
				env: { PATH: "/usr/bin:/bin" },
				execArgv: [],
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			});
			job.host = host;
			for (const [stream, pipe] of [[host.stdout!, stdout], [host.stderr!, stderr]] as const) {
				stream.on("data", (b) => data(b, pipe));
				stream.once("end", () => text(pipe.end(), pipe));
			}
			host.on("message", (msg: HostMessage) => {
				if (msg.type === "started") {
					commandPid = msg.pid;
					started.resolve(msg.pid);
				} else if (msg.type === "failed") failure = oneLine(msg.error, 200);
				else if (msg.type === "interrupted") this.stop(job, `helper interrupted (${msg.signal})`);
				else if (msg.type === "exit") {
					code = msg.code ?? undefined;
					commandSignal = msg.signal ?? undefined;
				} else if (msg.type === "finished") sweepSignal = msg.signal;
			});
			host.on("error", (e) => {
				failure = oneLine(e.message, 200);
			});
			host.once("close", settle);
			host.once("exit", (_code, signal) => {
				hostExit = { signal, groupPresent: !!host.pid && groupMayRemain(host.pid) };
				// A surviving or escaped process may retain the pipes. Drain what's available, not its entire lifetime.
				const t = setTimeout(settle, 100);
				if (hostExit.groupPresent) host.off("close", settle);
				else host.once("close", () => clearTimeout(t));
			});
			host.send(
				{
					type: "start",
					shell: launch.shell,
					args: launch.args,
					command: launch.prefix ? `${launch.prefix}\n${options.command}` : options.command,
					cwd,
					env: launch.env,
				},
				(error) => {
					if (!error) return;
					failure = oneLine(error.message, 200);
					if (host.connected) host.disconnect();
				},
			);
			if (options.timeout !== undefined)
				job.timer = this.clock.later(() => this.stop(job, "timeout"), options.timeout * 1000);
		} catch (e) {
			failure = oneLine(String(e), 200);
			if (!job.host) settle();
			else if (job.host.connected) job.host.disconnect(); // wait for close, even if launching failed
		}
		this.changed();
		const pid = await started.promise;
		return { id, name: info.name, pid, wake: info.wake };
	}
	async close() {
		this.disposed = true;
		this.wakes.bind(undefined);
		this.listeners.clear();
		const jobs = [...this.jobs.values()];
		for (const j of jobs) this.stop(j, "shutdown");
		// Ending a session without ending pi (replacement, fork, an expired reload) must not leave an attached
		// command running. The abort is Esc's: pi kills the group once (a repeated abort is a no-op). Pi's exit
		// cleanup also knows these commands (one module copy in pi 1.7.0) and may signal again before exec
		// settles, exactly as for its own attached calls; this adds no PID-based signal of its own.
		const attached = [...this.attached];
		for (const f of attached) f.control.abort("kill");
		// One deadline for the whole session, even if a killed child never reports exit.
		let deadline: unknown;
		try {
			await Promise.race([
				Promise.all([...jobs.map((j) => j.done), ...attached.map((f) => f.settled.promise)]),
				new Promise<void>((resolve) => {
					deadline = this.clock.later(resolve, SHUTDOWN_DEADLINE);
				}),
			]);
		} finally {
			this.clock.cancel(deadline);
		}
		this.wakes.clear();
		this.jobs.clear();
		this.lostGroups.clear();
		this.removeLogs();
	}
	removeLogs() {
		if (this.directory) rmSync(this.directory, { force: true, recursive: true });
		this.directory = undefined;
	}
}
