// The subagents of this session for the hub (DESIGN.md §11): the `subagents` value of §11.2, its updates (§11.3)
// and the commands of §11.4. Which runs belong to the session is pi-subagents' decision: its event-bus RPC
// `status`, its launch events, and the run ids its tool results and notices recorded in this session's branch.
// Live per-step fields come from each owned run's `status.json`; foreground runs from the `subagent` tool's
// progress. No pi imports: pi's event bus, the branch and file access are passed in.
import { SubsGate } from "./subagent-gate.ts";
import { validSubagentId } from "./subagent-links.ts";
import { ParentJournal } from "./subagent-journal.ts";
import { REFRESH_BYTES, STATUS_MAX_BYTES, type readBounded, type ReadBudget, type RemoteAuthority } from "./subagent-files.ts";
import { SessionRecords } from "./subagent-records.ts";
import {
	type ForegroundCall,
	MAX_RUNS,
	MAX_STEPS,
	fitValue,
	isActiveState,
	validRunStatus,
	cleanText,
	runFromForeground,
	runFromStatus,
	type SubagentsValue,
	type SubRun,
} from "./subagent-runs.ts";
import { type ChildFileReader, ChildTranscript, type SubGetReply } from "./subagent-transcript.ts";
import type { Timers } from "./stream.ts";

type Any = any;

export const NOT_AVAILABLE = "Subagents are not available in this session";
export const RPC_REQUEST = "subagents:rpc:v1:request";
export const RPC_READY = "subagents:rpc:v1:ready";
const RPC_REPLY = "subagents:rpc:v1:reply:";
/** pi-subagents' events that mean "read status again" (its docs: refresh a host view without polling). */
export const REFRESH_EVENTS = [
	"subagent:jobs-changed",
	"subagent:async-started",
	"subagent:async-complete",
	"subagent:child-status",
	"subagent:process-terminal",
	"subagent:control-event",
	"task:subagent:lifecycle",
	RPC_READY,
];
export const PING_TIMEOUT_MS = 1500;
/** Below the hub's 30 s command timeout; steering alone may wait 3 s for a receipt. */
export const RPC_TIMEOUT_MS = 25_000;
export const REFRESH_DEBOUNCE_MS = 250;
/** While a run is active or a request pending, the value is rebuilt this often. */
export const TICK_MS = 1000;
/** Run files examined per pass (unfinished work continues on the next tick). */
export const MAX_EXAMINED = 64;
const MAX_TRANSCRIPTS = 8;
export const STEER_TEXT_MAX = 20_000;
export const ANSWER_TEXT_MAX = 8000;

export type EventBus = { on(name: string, fn: (data: Any) => void): (() => void) | void; emit(name: string, data: unknown): void };

export type SubagentsDeps = {
	events: EventBus;
	timers: Timers;
	/** This session's file (null for --no-session), id and cwd; a run's `sessionId` is the file, else the id. */
	session: () => { file: string | null; id: string; cwd: string };
	branch: () => Any[];
	readJournal: typeof readBounded;
	/** A run's `status.json`, or undefined (missing, unreadable, too big). */
	readStatus: (runId: string, budget: ReadBudget, signal: AbortSignal) => Promise<Any>;
	authority: (budget?: ReadBudget, signal?: AbortSignal) => Promise<RemoteAuthority>;
	/** The run's process is gone (pid dead, or another boot). */
	processGone: (status: Any) => boolean | Promise<boolean>;
	/** pid of this pi process: a workflow root recorded with it runs here. */
	ownPid: number;
	controlReady: (id: string, signal: AbortSignal) => Promise<boolean>;
	childReadable: (file: string, signal: AbortSignal) => Promise<boolean>;
	resumeMatches: (id: string, file: string, budget: ReadBudget, signal: AbortSignal) => Promise<boolean>;
	/** A bounded reader for a child session file, or undefined when the path rule refuses it. */
	childReader: (sessionFile: string) => ChildFileReader | undefined;
	send: (subs: SubagentsValue | null) => void;
	viewers: () => number;
	/** Sends a user message to this session (queued as steering while busy). */
	sendUserMessage: (text: string) => void | Promise<void>;
};

type OwnedRun = { run: SubRun; files: Map<number, string>; namesSession: boolean };

export class Subagents {
	d: SubagentsDeps;
	gate: SubsGate;
	records = new SessionRecords();
	active = false;
	/** undefined until the first ping answers or times out. */
	available: boolean | undefined;
	value: SubagentsValue | null = null;
	unsubscribe: Array<() => void> = [];
	/** Only displayed, independently authorised runs and their bounded validated transcript references. */
	owned = new Map<string, OwnedRun>();
	abort = new AbortController();
	pendingRpc = new Set<() => void>();
	/** Runs pi-subagents announced for this session (`subagent:async-started`), with their label. */
	launches = new Map<string, string | null>();
	/** Latest needs-attention reason per `<run>:<step>`. */
	reasons = new Map<string, string>();
	foreground = new Map<string, Omit<ForegroundCall, "details"> & { run?: SubRun }>();
	transcripts = new Map<string, { file: string; t: ChildTranscript }>();
	reading = new Map<string, Promise<SubGetReply>>();
	refreshing?: Promise<void>;
	activeReads = new Set<Promise<boolean>>();
	journal = new ParentJournal();
	pendingCandidates = new Set<string>();
	previousCandidates = new Map<string, boolean>();
	branchVersion = 0;
	sessionKey?: string;
	again = false;
	debounce: unknown;
	tick: unknown;
	generation = 0;

	constructor(deps: SubagentsDeps) {
		this.d = deps;
		this.gate = new SubsGate({ send: deps.send, viewers: deps.viewers, timers: deps.timers });
	}

	// ---------- lifecycle ----------

	/** A hub that lists the feature is connected: report from now on, starting with a complete value. */
	start(): void {
		this.stop();
		const key = this.currentSessionKey();
		if (key !== this.sessionKey) this.launches.clear();
		this.sessionKey = key;
		this.active = true;
		const gen = this.generation;
		for (const name of REFRESH_EVENTS) {
			const off = this.d.events.on(name, (data) => {
				if (this.active && gen === this.generation) this.onEvent(name, data);
			});
			if (typeof off === "function") this.unsubscribe.push(off);
		}
		void this.ping().then((ok) => {
			if (!this.active || gen !== this.generation) return;
			if (ok) this.markAvailable();
			else if (this.available !== true) {
				this.available = false;
				this.value = null;
				this.gate.offer(null);
			}
		});
	}

	/** Detached, disconnected or shutting down: no listeners, timers or reads remain. */
	stop(): void {
		this.active = false;
		this.generation++;
		for (const off of this.unsubscribe.splice(0)) {
			try {
				off();
			} catch {}
		}
		this.abort.abort();
		this.abort = new AbortController();
		for (const cancel of this.pendingRpc) cancel();
		this.gate.reset();
		this.refreshing = undefined;
		this.again = false;
		this.pendingCandidates.clear();
		this.previousCandidates.clear();
		this.journal = new ParentJournal();
		this.available = undefined;
		this.value = null;
		this.records.reset();
		this.reasons.clear();
		this.transcripts.clear();
		this.reading.clear();
		this.owned.clear();
		this.clearTimer("debounce");
		this.clearTimer("tick");
		this.foreground.clear();
	}

	currentSessionKey(): string {
		const { id, file } = this.d.session();
		return JSON.stringify([id, file]);
	}

	endSession(): void {
		this.stop();
		this.sessionKey = undefined;
		this.launches.clear();
	}

	/** The branch changed (tree navigation): records are read again from scratch. */
	branchChanged(): void {
		this.branchVersion++;
		this.owned.clear();
		this.pendingCandidates.clear();
		this.previousCandidates.clear();
		this.journal = new ParentJournal();
		this.records.reset();
		if (this.active) this.scheduleRefresh(0);
	}

	/** The first viewer arrived: live fields held back are sent. */
	viewersArrived(): void {
		if (this.active && this.value) this.gate.offer(this.value);
	}

	clearTimer(which: "debounce" | "tick"): void {
		if (this[which] !== undefined) this.d.timers.clearTimeout(this[which]);
		this[which] = undefined;
	}

	markAvailable(): void {
		this.available = true;
		this.scheduleRefresh(0);
	}

	// ---------- pi-subagents RPC ----------

	rpc(method: string, params?: object, timeoutMs = RPC_TIMEOUT_MS): Promise<Any> {
		const requestId = `rc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		return new Promise((resolve, reject) => {
			let done = false;
			let off: (() => void) | void = undefined;
			const finish = () => {
				done = true;
				this.pendingRpc.delete(cancel);
				this.d.timers.clearTimeout(timer);
				if (typeof off === "function") off();
			};
			const cancel = () => { finish(); reject(new Error(NOT_AVAILABLE)); };
			this.pendingRpc.add(cancel);
			const timer = this.d.timers.setTimeout(() => {
				if (done) return;
				finish();
				reject(new Error("pi-subagents did not answer"));
			}, timeoutMs);
			off = this.d.events.on(`${RPC_REPLY}${requestId}`, (reply: Any) => {
				if (done) return;
				finish();
				if (reply?.success) return resolve(reply.data);
				const e = new Error(cleanText(reply?.error?.message, 2000) ?? "pi-subagents request failed") as Error & { code?: string };
				e.code = reply?.error?.code;
				reject(e);
			});
			this.d.events.emit(RPC_REQUEST, { version: 1, requestId, method, ...(params ? { params } : {}) });
		});
	}

	ping(): Promise<boolean> {
		return this.rpc("ping", undefined, PING_TIMEOUT_MS).then(
			(d) => d?.version === 1,
			() => false,
		);
	}

	// ---------- events ----------

	ownsSessionId(v: unknown): boolean {
		const s = this.d.session();
		return typeof v === "string" && (v === s.file || v === s.id);
	}

	onEvent(name: string, data: Any): void {
		if (name === RPC_READY) {
			if (this.available !== true) this.markAvailable();
			else this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
			return;
		}
		if (name === "subagent:async-started" && validSubagentId(data?.id) && this.ownsSessionId(data?.sessionId)) {
			this.launches.delete(data.id);
			this.launches.set(data.id, cleanText(data.description, 120));
		} else if (name === "subagent:control-event") {
			const ev = data?.event;
			if (validSubagentId(ev?.runId) && ev.to === "needs_attention" && typeof ev.reason === "string" && ev.reason.length <= 64) {
				this.reasons.set(`${ev.runId}:${Number.isSafeInteger(ev.index) ? ev.index : 0}`, ev.reason);
				if (this.reasons.size > 500) this.reasons.delete(this.reasons.keys().next().value!);
			}
		}
		this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
	}

	/** `tool_execution_start` / `_update` / `_end` of the `subagent` tool: foreground runs (§11.3). */
	toolStart(toolCallId: string, toolName: string, args: Any): void {
		if (!this.active || toolName !== "subagent" || args?.action || args?.async === true) return;
		this.foreground.set(toolCallId, { id: toolCallId, args: { agent: cleanText(args?.agent, 120), label: cleanText(args?.label, 120), cwd: cleanText(args?.cwd, 4096) }, startedAt: this.d.timers.now(), cwd: this.d.session().cwd });
	}

	toolUpdate(toolCallId: string, toolName: string, partial: Any): void {
		if (!this.active || toolName !== "subagent") return;
		const details = partial?.details;
		if (details?.asyncId || !Array.isArray(details?.progress) || details.mode === "management") return;
		let call = this.foreground.get(toolCallId);
		if (!call) {
			// Attached while the call was already running.
			call = { id: toolCallId, args: {}, startedAt: this.d.timers.now(), cwd: this.d.session().cwd };
			this.foreground.set(toolCallId, call);
		}
		call.run = runFromForeground({ ...call, details }, { transcript: () => false });
		this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
	}

	toolEnd(toolCallId: string, toolName: string): void {
		if (!this.active || (toolName !== "subagent" && toolName !== "subagent_supervisor")) return;
		this.foreground.delete(toolCallId);
		this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
	}

	/** A custom message or entry was appended (supervisor request, reply, notice). */
	appended(): void {
		if (this.active) this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
	}

	// ---------- building the value ----------

	scheduleRefresh(ms: number): void {
		if (!this.active || this.available !== true || this.debounce !== undefined) return;
		this.debounce = this.d.timers.setTimeout(() => {
			this.debounce = undefined;
			void this.refresh();
		}, ms);
	}

	async refresh(): Promise<void> {
		if (!this.active || this.available !== true) return;
		if (this.refreshing) {
			this.again = true;
			return;
		}
		const gen = this.generation, branch = this.branchVersion;
		try {
			await (this.refreshing = this.rebuild(gen, branch));
		} catch {
			if (this.active && gen === this.generation && branch === this.branchVersion) {
				this.owned.clear();
				this.value = { runs: [], requests: [] };
				this.gate.offer(this.value);
			}
		} finally {
			if (gen === this.generation) this.refreshing = undefined;
		}
		if (gen !== this.generation || !this.active) return;
		if (this.again) {
			this.again = false;
			this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
		}
		this.clearTimer("tick");
		const busy = this.value && (this.value.runs.some((r) => isActiveState(r.state)) || this.value.requests.some((q) => q.state === "pending"));
		if (busy || this.pendingCandidates.size || this.journal.more) {
			this.tick = this.d.timers.setTimeout(() => {
				this.tick = undefined;
				this.scheduleRefresh(0);
			}, TICK_MS);
		}
	}

	/** Build only the bounded surface we display or act on. The file probes read metadata, not transcript contents. */
	async project(st: Any, records: SessionRecords, authority: RemoteAuthority, lost: boolean, budget: ReadBudget, signal: AbortSignal): Promise<OwnedRun> {
		const reasons = new Map<number, string>();
		for (const [k, r] of this.reasons) if (k.startsWith(`${st.runId}:`)) reasons.set(Number(k.slice(st.runId.length + 1)), r);
		const waiting = new Set(records.requestList((id) => id === st.runId ? st.state : undefined).filter((q) => q.state === "pending").map((q) => q.i));
		const readable = new Set<string>(), resumable = new Set<string>();
		if (!lost && st.mode !== "workflow") for (const step of (st.steps ?? []).slice(0, MAX_STEPS)) {
			const file = step.sessionFile;
			if (typeof file !== "string" || readable.has(file) || !await this.d.childReadable(file, signal)) continue;
			readable.add(file);
			if (["paused", "complete", "completed", "partial", "failed"].includes(st.state) && await this.d.resumeMatches(st.runId, file, budget, signal)) resumable.add(file);
		}
		const run = runFromStatus(st, { lost, workflowInProcess: st.pid === this.d.ownPid, parent: st.parentWorkflowRunId, reasons, waiting, authority,
			label: this.launches.get(st.runId), transcript: (f) => typeof f === "string" && readable.has(f), resumeMatches: (f) => resumable.has(f) })!;
		const files = new Map(run.steps.filter((s) => s.transcript).map((s) => [s.i, st.steps[s.i].sessionFile as string]));
		return { run, files, namesSession: this.ownsSessionId(st.sessionId) };
	}

	/** File contents may narrow a journal grant, never create a candidate. */
	async rebuild(gen: number, branch: number): Promise<void> {
		const signal = this.abort.signal, records = this.records;
		records.scan(this.d.branch());
		const budget: ReadBudget = { remaining: REFRESH_BYTES };
		const [status, authority] = await Promise.all([this.rpc("status").catch(() => undefined), this.d.authority(budget, signal)]);
		if (signal.aborted) return;
		const rpcIds: string[] = Array.isArray(status?.asyncSnapshot?.runs) ? status.asyncSnapshot.runs.map((r: Any) => r?.id).filter(validSubagentId) : [];
		const vouched = new Set([...rpcIds, ...[...this.launches.keys()].reverse()]);
		const file = this.d.session().file, journal = this.journal;
		if (file && records.runs.length) await journal.update(file, records.witnesses, this.d.readJournal, budget, signal);
		else journal.more = false;
		if (signal.aborted || branch !== this.branchVersion) return;
		const candidates = new Set([...vouched, ...records.runs.slice().reverse().filter((id) => file && journal.located(id, records.witnesses.get(id)))]);
		const fresh = [...candidates].filter((id) => !this.previousCandidates.has(id) || (vouched.has(id) && !this.previousCandidates.get(id)));
		const pending = new Set([...fresh, ...(this.pendingCandidates.size ? [...this.pendingCandidates].filter((id) => candidates.has(id)) : candidates)]);
		const waitingLive = [...pending].filter((id) => vouched.has(id));
		const waitingJournal = [...pending].filter((id) => !vouched.has(id));
		const repoll = [...vouched].filter((id) => !pending.has(id) && (waitingJournal.length || this.owned.has(id)));
		const foreground: SubRun[] = [];
		for (const { run } of this.foreground.values()) {
			if (run && validSubagentId(run.id)) foreground.push(run);
			if (foreground.length === MAX_RUNS) break;
		}
		const owned = new Map([...this.owned].filter(([id, held]) => vouched.has(id) || (held.namesSession && candidates.has(id))));
		const parentOf = new Map<string, { id: string; at: number }>();
		let examined = foreground.length;
		for (const id of [...waitingLive, ...repoll, ...waitingJournal]) {
			if (signal.aborted || branch !== this.branchVersion) return;
			if (examined >= MAX_EXAMINED || budget.remaining <= 0) break;
			// Recheck live candidates on continuations, but repeated reads can't consume the
			// last slot/bytes needed for an outstanding journal witness and its status reads.
			const repeat = !pending.has(id), reserve = repeat && waitingJournal.length ? 3 * STATUS_MAX_BYTES + 1 : 0;
			if (reserve && (examined + 1 >= MAX_EXAMINED || budget.remaining <= reserve)) continue;
			const allowance = budget.remaining - reserve, runBudget: ReadBudget = { remaining: allowance };
			examined++;
			try {
				const authorised = (s: Any) => validRunStatus(s) && s.runId === id && (vouched.has(id) || this.ownsSessionId(s.sessionId));
				if (!vouched.has(id) && !await journal.confirms(file!, id, records.witnesses.get(id)!, this.d.readJournal, runBudget, signal)) {
					if (!runBudget.exhausted) owned.delete(id);
					continue;
				}
				let st = await this.d.readStatus(id, runBudget, signal);
				if (runBudget.exhausted) continue;
				if (signal.aborted || !authorised(st)) { owned.delete(id); continue; }
				let lost = false;
				if (isActiveState(st.state) && !(st.mode === "workflow" && st.pid === this.d.ownPid) && await this.d.processGone(st)) {
					if (signal.aborted) return;
					st = await this.d.readStatus(id, runBudget, signal);
					if (runBudget.exhausted) continue;
					if (signal.aborted || !authorised(st)) { owned.delete(id); continue; }
					lost = isActiveState(st.state) && await this.d.processGone(st);
				}
				// Detach substring backing stores from the parsed, potentially megabyte-sized status.
				owned.set(id, structuredClone(await this.project(st, records, authority, lost, runBudget, signal)));
				if (st.mode === "workflow") for (const child of (st.steps ?? []).slice(0, MAX_EXAMINED)) {
					if (!validSubagentId(child.runId) || child.runId === id || !candidates.has(child.runId)) continue;
					const at = st.startedAt ?? 0;
					if (!parentOf.has(child.runId) || at > parentOf.get(child.runId)!.at) parentOf.set(child.runId, { id, at });
				}
			} catch { if (!runBudget.exhausted) owned.delete(id); }
			finally {
				budget.remaining -= allowance - runBudget.remaining;
				if (!runBudget.exhausted) pending.delete(id);
			}
		}
		if (signal.aborted || gen !== this.generation || branch !== this.branchVersion || this.currentSessionKey() !== this.sessionKey) return;
		this.pendingCandidates = pending;
		this.previousCandidates = new Map([...candidates].map((id) => [id, vouched.has(id)]));
		for (const [id, { run }] of owned) {
			run.parent = parentOf.get(id)?.id ?? (run.parent && owned.get(run.parent)?.run.mode === "workflow" ? run.parent : null);
		}
		const runs = [...owned.values()].map((o) => o.run);
		for (const run of foreground) if (!owned.has(run.id)) runs.push(run);
		const requests = records.requestList((id) => owned.get(id)?.run.state);
		this.value = fitValue({ runs, requests });
		this.owned = new Map(this.value.runs.filter((r) => owned.has(r.id)).map((r) => [r.id, owned.get(r.id)!]));
		this.value.requests = this.value.requests.filter((q) => this.owned.has(q.run));
		for (const [key, entry] of this.transcripts) {
			const split = key.lastIndexOf(":");
			if (this.owned.get(key.slice(0, split))?.files.get(Number(key.slice(split + 1))) !== entry.file) this.transcripts.delete(key);
		}
		this.gate.offer(this.value);
	}

	// ---------- commands (§11.4) ----------

	/** Complete the decision and invoke `use` in the same turn. A rebuild overlapping a probe must settle
	 * before deciding again; an abandoned branch/attachment is never retried. */
	async withTarget<T>(id: string, cmd: Any, use: (target: OwnedRun, records: SessionRecords) => T): Promise<Awaited<T>> {
		const signal = this.abort.signal, branch = this.branchVersion;
		const current = () => {
			if (signal.aborted) throw new Error(NOT_AVAILABLE);
			if (branch !== this.branchVersion || this.sessionKey !== this.currentSessionKey() || !this.owned.has(id)) throw new Error("Unknown run");
		};
		for (;;) {
			current();
			if (this.refreshing) { await this.refreshing.catch(() => {}); continue; }
			const published = this.owned;
			const budget = { remaining: REFRESH_BYTES };
			const policy = cmd.t === "sub_stop" || cmd.t === "sub_steer" ? await this.d.authority(budget, signal) : { stop: true, steer: true };
			current();
			if (cmd.t === "sub_stop" && !policy.stop) throw new Error("Stopping agents needs the terminal on this device");
			if (cmd.t === "sub_steer" && !policy.steer) throw new Error("Steering agents needs the terminal on this device");
			const st = await this.d.readStatus(id, budget, signal);
			current();
			if (!validRunStatus(st) || st.runId !== id) throw new Error("Unknown run");
			const records = new SessionRecords();
			records.scan(this.d.branch());
			const file = this.d.session().file, witness = records.witnesses.get(id);
			const journalGrant = () => !!file && !!witness && records.witnesses.get(id) === witness && this.ownsSessionId(st.sessionId);
			const onDisk = () => journalGrant() && this.journal.confirms(file!, id, witness!, this.d.readJournal, budget, signal);
			const persisted = !this.launches.has(id) && await onDisk();
			current();
			let rpcGrant = false;
			if (!this.launches.has(id) && !persisted) {
				const status = await this.rpc("status");
				rpcGrant = status?.asyncSnapshot?.runs?.some((r: Any) => r?.id === id) === true;
			}
			current();
			if (!rpcGrant && !this.launches.has(id) && !persisted) throw new Error("Unknown run");
			const lost = isActiveState(st.state) && !(st.mode === "workflow" && st.pid === this.d.ownPid) && await this.d.processGone(st);
			const target = await this.project(st, records, policy, lost, budget, signal);
			if (["sub_pause", "sub_stop", "sub_steer"].includes(cmd.t) && target.run.can.some((a) => "sub_" + a === cmd.t) && !await this.d.controlReady(id, signal)) throw new Error("Run control directory is unavailable");
			current();
			if (!rpcGrant && !this.launches.has(id) && !await onDisk()) throw new Error("Unknown run");
			current();
			if (this.refreshing || this.owned !== published) continue;
			records.scan(this.d.branch());
			if (!rpcGrant && !this.launches.has(id) && !journalGrant()) throw new Error("Unknown run");
			const shown = published.get(id)!;
			target.run.can = target.run.can.filter((a) => shown.run.can.includes(a));
			for (const step of target.run.steps) {
				step.can = step.can.filter((a) => shown.run.steps.find((s) => s.i === step.i)?.can.includes(a));
				if (target.files.get(step.i) !== shown.files.get(step.i)) { step.transcript = false; step.can = step.can.filter((a) => a !== "resume"); }
			}
			return await use(target, records);
		}
	}

	async command(cmd: Any): Promise<object> {
		if (!this.active || this.available !== true) throw new Error(NOT_AVAILABLE);
		if (cmd.t === "sub_answer") return this.answer(cmd);
		return this.withTarget(cmd.run, cmd, ({ run }) => this.dispatch(run, cmd));
	}

	private async dispatch(run: SubRun, cmd: Any): Promise<object> {
		const signal = this.abort.signal;
		const refuse = (what: string) => new Error(`This run cannot be ${what} now`);
		switch (cmd.t) {
			case "sub_steer": {
				if (!run.can.includes("steer")) throw refuse("steered");
				const i = this.stepIndex(run, cmd.i);
				if (!run.steps.find((s) => s.i === i)!.can.includes("steer")) throw new Error("This step cannot be steered now");
				const text = this.text(cmd.text, STEER_TEXT_MAX);
				if (cmd.mode !== undefined && cmd.mode !== "followUp" && cmd.mode !== "steer") throw new Error("Unknown steer mode");
				const mode = cmd.mode === "followUp" ? "follow_up" : "steer";
				const data = await this.rpc("steer", { id: run.id, index: i, message: text, mode });
				if (signal.aborted) throw new Error(NOT_AVAILABLE);
				this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
				const receipt = data?.details?.steering?.deliveryStatus;
				return receipt === "delivered" ? { delivered: true } : { delivered: false, note: receipt === "queued" ? "queued" : "unconfirmed" };
			}
			case "sub_pause":
				if (!run.can.includes("pause")) throw refuse("paused");
				await this.rpc("interrupt", { id: run.id });
				if (signal.aborted) throw new Error(NOT_AVAILABLE);
				this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
				return {};
			case "sub_stop":
				if (!run.can.includes("stop")) throw refuse("stopped");
				await this.rpc("stop", { id: run.id });
				if (signal.aborted) throw new Error(NOT_AVAILABLE);
				this.scheduleRefresh(REFRESH_DEBOUNCE_MS);
				return {};
			case "sub_resume": {
				if (!run.can.includes("resume")) throw refuse("resumed");
				const i = this.stepIndex(run, cmd.i);
				if (!run.steps.find((s) => s.i === i)!.can.includes("resume")) throw new Error("This step cannot be resumed now");
				const text = this.text(cmd.text, STEER_TEXT_MAX);
				const data = await this.rpc("resume", { id: run.id, index: i, message: text });
				if (signal.aborted) throw new Error(NOT_AVAILABLE);
				const next = data?.details?.asyncId ?? data?.details?.runId;
				if (!validSubagentId(next)) throw new Error("pi-subagents did not report the new run");
				// The launch event or journaled tool result (not this management reply) establishes ownership.
				this.scheduleRefresh(0);
				return { run: next };
			}
			case "sub_get":
				return this.transcript(run, cmd);
			default:
				throw new Error(`unknown command ${cmd.t}`);
		}
	}

	stepIndex(run: SubRun, i: unknown): number {
		const n = i === undefined || i === null ? 0 : i;
		if (typeof n !== "number" || !run.steps.some((s) => s.i === n)) throw new Error("Unknown step");
		return n;
	}

	text(v: unknown, max: number): string {
		if (typeof v !== "string" || !v.trim()) throw new Error("text is required");
		if (v.length > max) throw new Error(`text is longer than ${max} characters`);
		return v;
	}

	async transcript(run: SubRun, cmd: Any): Promise<SubGetReply> {
		const i = this.stepIndex(run, cmd.i);
		const step = run.steps.find((s) => s.i === i)!;
		const file = this.owned.get(run.id)?.files.get(i);
		const reader = step.transcript && typeof file === "string" ? this.d.childReader(file) : undefined;
		if (!reader) throw new Error("This step has no transcript to show");
		const key = `${run.id}:${i}`;
		const signal = this.abort.signal;
		const branch = this.branchVersion;
		const result = (async () => {
			await this.reading.get(key)?.catch(() => {});
			if (signal.aborted || this.owned.get(run.id)?.files.get(i) !== file) throw new Error("Unknown run");
			let entry = this.transcripts.get(key);
			if (!entry || entry.file !== file) entry = { file: file as string, t: new ChildTranscript() };
			while (this.activeReads.size >= 2) await Promise.race(this.activeReads).catch(() => {});
			if (signal.aborted || this.owned.get(run.id)?.files.get(i) !== file) throw new Error("Unknown run");
			const read = entry.t.update(reader, signal);
			this.activeReads.add(read);
			try { if (!await read) throw new Error("The transcript cannot be read yet"); }
			finally { this.activeReads.delete(read); }
			if (signal.aborted || branch !== this.branchVersion) throw new Error("Unknown run");
			return this.withTarget(run.id, cmd, (fresh) => {
				if (!fresh.run.steps[i]?.transcript || fresh.files.get(i) !== file) throw new Error("This step has no transcript to show");
				this.transcripts.delete(key);
				this.transcripts.set(key, entry);
				while (this.transcripts.size > MAX_TRANSCRIPTS) this.transcripts.delete(this.transcripts.keys().next().value!);
				return entry.t.page(cmd.cursor ?? null);
			});
		})();
		this.reading.set(key, result);
		try { return await result; } finally { if (this.reading.get(key) === result) this.reading.delete(key); }
	}

	async answer(cmd: Any): Promise<object> {
		const shown = this.value?.requests.find((q) => q.id === cmd.req);
		if (!shown) throw new Error("Unknown request");
		if (shown.state !== "pending") throw new Error(`This request is ${shown.state}`);
		const text = this.text(cmd.text, ANSWER_TEXT_MAX);
		return this.withTarget(shown.run, cmd, async ({ run }, records) => {
			const current = this.value?.requests.find((q) => q.id === shown.id && q.run === shown.run);
			const req = records.requestList((id) => id === run.id ? run.state : undefined).find((q) => q.id === shown.id);
			if (!current || !req) throw new Error("Unknown request");
			for (const q of [current, req]) if (q.state !== "pending") throw new Error(`This request is ${q.state}`);
			await this.d.sendUserMessage(answerPrompt(req, text));
			return {};
		});
	}
}

/**
 * The user message `sub_answer` sends (§11.4): the parent model is asked to pass the answer on verbatim with
 * `subagent_supervisor`, the only supported way to reply to a child's supervisor request.
 */
export function answerPrompt(req: { id: string; agent: string; run: string }, text: string): string {
	return [
		`[Pi Remote] The user answered the supervisor request ${req.id} from subagent ${req.agent} (run ${req.run}).`,
		`Reply to it now with subagent_supervisor({ action: "reply", replyTo: "${req.id}", message: <the answer> }), passing the answer below verbatim as the message, and do nothing else.`,
		"",
		"Answer:",
		text,
	].join("\n");
}
