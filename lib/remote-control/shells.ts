import { adoptedInfo, type JobInfo } from "../shells/jobs.ts";
import { clipText } from "../shells/output.ts";
import { SHELLS_KEY, type ShellRegistry } from "../shells/registry.ts";
import type { BackgroundRefusal, ForegroundInfo, ShellView } from "../shells/runner.ts";
import type { Timers } from "./stream.ts";

const JOB_ID = /^s[0-9]{1,6}$/;
const MIN_INTERVAL = 1000;
const POLL_INTERVAL = 2000;
const TEXT_LIMIT = 256 * 1024;
/** §14.4: an attached command is reported after 2 s, at most 8 of them; the hub takes a `call` of up to 128 characters. */
const FG_AFTER = 2000;
const FG_LIMIT = 8;
const CALL_LIMIT = 128;
const NOT_FOREGROUND = "This command is no longer in the foreground.";
const REFUSALS: Record<BackgroundRefusal, string> = {
	ended: NOT_FOREGROUND,
	stopping: NOT_FOREGROUND,
	closed: NOT_FOREGROUND,
	limit: "8 shells are already running. Stop one first.",
	log: "Could not move the command to the background: no log file could be created.",
};

type Manager = { getSessionId(): string };
/** §14.4: `fg` and `call` are sent only to a hub with `shells_fg`. */
type ReportedJob = JobInfo & { fg?: true; call?: string };
type ShellsValue = { jobs: ReportedJob[] };
type Options = {
	events: { on(name: string, fn: (event: unknown) => void): () => void };
	send: (value: ShellsValue) => void;
	viewers: () => number;
	timers: Timers;
};

export function shellSessionView(manager: Manager) {
	return (globalThis as typeof globalThis & { [SHELLS_KEY]?: Pick<ShellRegistry, "get"> })[SHELLS_KEY]?.get(manager);
}

export function shellHoldCount(manager: Manager): number {
	const view: (ShellView & { runningCount?: () => number }) | undefined = shellSessionView(manager);
	if (!view) return 0;
	if (view.holdCount) return view.holdCount();
	// A view from before the update can survive a /reload; only the new view can verify lost groups' exit.
	const jobs = view.list();
	return (view.runningCount?.() ?? (view.foreground().length + jobs.filter(j => j.state === "running").length)) +
		jobs.filter(j => j.state === "lost").length;
}

/** The move/take guard consults the local registry, not the reported, viewer-dependent list. */
export function shellsRunning(manager: Manager): boolean {
	const view = shellSessionView(manager);
	return !!view && (view.foreground().length > 0 || view.list().some(j => j.state === "running" || j.state === "lost"));
}

/** A `call` the hub takes (§14.4): 1 to 128 characters. */
const validCall = (call: string | undefined): call is string => !!call && call.length <= CALL_LIMIT;

/**
 * `calls`: job id to the toolCallId of the `bash` call it came from (§14.4), only for a hub with `shells_fg`.
 * `taken`: calls already in the frame (attached jobs); a job whose call is taken, empty or too long is sent
 * without one, so no two jobs in a frame share a `call`.
 */
export function shellsValue(list: JobInfo[], calls?: ReadonlyMap<string, string>, taken = new Set<string>()): ShellsValue {
	const jobs: ReportedJob[] = [];
	const valid = list.filter((j) => JOB_ID.test(j.id));
	const finished = valid.filter((j) => j.state !== "running");
	// Preserve registry display order, but apply the finished cap by completion time, not start time.
	const recent = finished.length > 20 ? new Set(finished.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, 20)) : undefined;
	let running = 0;
	for (const j of valid) {
		if (j.state === "running" ? ++running > 8 : recent && !recent.has(j)) continue;
		const call = calls?.get(j.id);
		const linked = validCall(call) && !taken.has(call);
		if (linked) taken.add(call);
		jobs.push({
			id: j.id, name: clipText(j.name, 40), command: clipText(j.command, 200), state: j.state,
			exit: typeof j.exit === "string" ? clipText(j.exit, 120) : j.exit, wake: j.wake,
			startedAt: j.startedAt, endedAt: j.endedAt, lastLine: clipText(j.lastLine, 200),
			...(j.state === "lost" && j.pid !== undefined ? { pid: j.pid } : {}),
			...(linked ? { call } : {}),
		});
	}
	return { jobs };
}

/**
 * A model `bash` call attached for 2 s, as an `fg` job. Its `call` is pi's toolCallId unchanged: the
 * transcript sends a tool block with `id` = the toolCall content block's id, which is pi's toolCallId.
 */
function foregroundJob(f: ForegroundInfo & { id: string }): ReportedJob {
	const info = adoptedInfo(f.id, f.command, "none", f.startedAt);
	return { ...info, lastLine: clipText(f.lastLine, 200), fg: true, call: f.toolCallId };
}

/** DESIGN §14: a connection owns the view subscription, the ready listener and both timers. */
export class Shells {
	private opts: Options;
	private manager?: Manager;
	private sessionId?: string;
	private view?: ShellView;
	private offReady?: () => void;
	private offView?: () => void;
	private poll: unknown;
	private trailing: unknown;
	private lastAt = -Infinity;
	private sentFull?: string;
	private sentCore?: string;
	/** The hub has `shells_fg`. */
	private fg = false;
	private fgTimer: unknown;
	private refreshing = false;

	constructor(opts: Options) {
		this.opts = opts;
	}

	ready(manager: Manager | undefined, features: unknown): void {
		this.stop();
		if (!manager || !Array.isArray(features) || !features.includes("shells")) return;
		this.manager = manager;
		this.sessionId = manager.getSessionId();
		this.fg = features.includes("shells_fg");
		this.offReady = this.opts.events.on("shells:ready", (event) => {
			if (event && typeof event === "object" && "sessionId" in event && event.sessionId === this.sessionId) this.bindView();
		});
		this.bindView();
	}

	private bindView(): void {
		if (!this.manager || this.manager.getSessionId() !== this.sessionId) return;
		this.offView?.();
		this.view = shellSessionView(this.manager);
		this.offView = this.view?.subscribe(() => this.refresh());
		this.refresh();
	}

	refresh(): void {
		if (!this.manager || this.manager.getSessionId() !== this.sessionId) return;
		// assignId announces a change to subscribers, this reporter included.
		if (this.refreshing) return;
		this.refreshing = true;
		try {
			this.update();
		} finally {
			this.refreshing = false;
		}
	}

	/**
	 * The attached calls due for report (2 s old, valid call not shared with an older one, at most 8, oldest
	 * first); arms the timer for the next one.
	 */
	private dueForeground(): ForegroundInfo[] {
		const { timers } = this.opts;
		if (this.fgTimer !== undefined) timers.clearTimeout(this.fgTimer);
		this.fgTimer = undefined;
		if (!this.fg || !this.view) return [];
		const now = timers.now();
		const due: ForegroundInfo[] = [];
		let next = Infinity;
		const seen = new Set<string>();
		for (const f of this.view.foreground()) {
			if (!validCall(f.toolCallId) || seen.has(f.toolCallId)) continue;
			seen.add(f.toolCallId);
			if (f.startedAt + FG_AFTER > now) next = Math.min(next, f.startedAt + FG_AFTER);
			else if (due.length < FG_LIMIT) due.push(f);
		}
		if (next !== Infinity) {
			this.fgTimer = timers.setTimeout(() => {
				this.fgTimer = undefined;
				this.refresh();
			}, next - now);
		}
		return due;
	}

	private update(): void {
		const list = this.view?.list() ?? [];
		const due = this.dueForeground();
		// The adopted job itself keeps its call (the registry survives a `/reload`, and a hand-over can come
		// before the first `fg` frame or while disconnected).
		const listed = this.fg && this.view ? shellsValue(list, this.view.calls(), new Set(due.map((f) => f.toolCallId))) : shellsValue(list);
		const { timers } = this.opts;
		const viewed = this.opts.viewers() > 0;
		if (viewed && (due.length > 0 || listed.jobs.some((j) => j.state === "running"))) {
			this.poll ??= timers.setTimeout(() => {
				this.poll = undefined;
				this.refresh();
			}, POLL_INTERVAL);
		} else if (this.poll !== undefined) {
			timers.clearTimeout(this.poll);
			this.poll = undefined;
		}

		const wait = this.lastAt + MIN_INTERVAL - timers.now();
		// A call gets its id only when it is sent, so a command that ends while the frame waits uses none.
		if (wait > 0 && due.some((f) => f.id === undefined)) return this.trail(wait);
		const value = due.length ? { jobs: [...due.map((f) => this.report(f)), ...listed.jobs] } : listed;

		const core = JSON.stringify(value.jobs.map((j) => (j.fg ? [j.id, j.state, 1] : [j.id, j.state])));
		if (!viewed && core === this.sentCore) return;
		const full = JSON.stringify(value);
		if (full === this.sentFull) return;
		if (wait > 0) return this.trail(wait);
		this.lastAt = timers.now();
		this.sentCore = core;
		this.sentFull = full;
		this.opts.send(value);
	}

	private trail(wait: number): void {
		// Re-read at the deadline rather than send a superseded notification.
		this.trailing ??= this.opts.timers.setTimeout(() => {
			this.trailing = undefined;
			this.refresh();
		}, wait);
	}

	private report(f: ForegroundInfo): ReportedJob {
		return foregroundJob({ ...f, id: f.id ?? this.view!.assignId(f.toolCallId) });
	}

	async command(manager: Manager, cmd: { t: "shell_get" | "shell_stop" | "shell_background"; job?: unknown; cursor?: unknown }) {
		if (!this.manager || (cmd.t === "shell_background" && !this.fg)) throw new Error("Shells are not available in this session");
		if (manager !== this.manager || manager.getSessionId() !== this.sessionId) throw new Error("Shell session is no longer live");
		if (typeof cmd.job !== "string" || !JOB_ID.test(cmd.job)) throw new Error("Invalid shell job id");
		const view = shellSessionView(manager);
		// Only ids already given out (and so reported) can match an attached call.
		const attached = this.fg && view?.foreground().some((f) => f.id === cmd.job);
		if (cmd.t === "shell_background") {
			// Also a command that has just ended or been handed over: its removal frame may still be on its way.
			if (!view || !attached) throw new Error(NOT_FOREGROUND);
			const result = view.background(cmd.job);
			if ("refused" in result) throw new Error(REFUSALS[result.code]);
			return { state: result.state };
		}
		const job = view?.list().find((j) => j.id === cmd.job);
		if (!view || (!job && !attached)) throw new Error(`Unknown shell ${cmd.job} in this session`);
		if (cmd.t === "shell_stop") {
			if (job?.state === "lost") {
				const target = job.pid === undefined ? "the process" : `pid ${job.pid}`;
				throw new Error(`Pi no longer controls ${job.id}; check ${target} by hand`);
			}
			return view.stop(cmd.job);
		}
		const { cursor } = cmd;
		if (cursor != null && (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0)) {
			throw new Error("Invalid shell read cursor");
		}
		const read = view.read(cmd.job, cursor == null ? { mode: "wire", lines: 200 } : { mode: "wire", cursor });
		if (Buffer.byteLength(read.text) <= TEXT_LIMIT) return read;
		const bytes = Buffer.from(read.text);
		let start = bytes.length - TEXT_LIMIT;
		while ((bytes[start] & 0xc0) === 0x80) start++;
		return { ...read, text: bytes.toString("utf8", start), dropped: true };
	}

	stop(): void {
		this.offReady?.();
		this.offView?.();
		if (this.poll !== undefined) this.opts.timers.clearTimeout(this.poll);
		if (this.trailing !== undefined) this.opts.timers.clearTimeout(this.trailing);
		if (this.fgTimer !== undefined) this.opts.timers.clearTimeout(this.fgTimer);
		this.poll = this.trailing = this.fgTimer = undefined;
		this.fg = false;
		this.offReady = this.offView = undefined;
		this.manager = this.view = undefined;
		this.sessionId = this.sentCore = this.sentFull = undefined;
		this.lastAt = -Infinity;
	}
}
