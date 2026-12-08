// pi-subagents run data → the `subagents` value of DESIGN.md §11.2: run and step mapping from `status.json` and
// from the `subagent` tool's foreground progress, attention, `can`, ordering and caps, and the live-field rule of
// §11.3. No pi imports. Everything read here is untrusted: strings are cleaned and cut, ids are checked.
import type { RemoteAuthority } from "./subagent-files.ts";
import { validSubagentId } from "./subagent-links.ts";

type Any = any;

export type RunState = "queued" | "running" | "paused" | "complete" | "partial" | "failed" | "stopped" | "rejected" | "lost";
export type StepStatus = "pending" | "running" | "complete" | "failed" | "partial" | "paused" | "stopped" | "rejected";
export type Attention = "supervisor" | "idle" | "tool_open" | "tool_failures" | "limit";
export type Action = "steer" | "pause" | "stop" | "resume";

export type SubStep = {
	i: number;
	agent: string;
	label: string | null;
	status: StepStatus;
	model: string | null;
	thinking: string | null;
	attention: Attention | null;
	tool: { name: string; args: string | null; since: number | null } | null;
	progress: string | null;
	turns: number | null;
	tools: number | null;
	tokens: { total: number | null; window: number | null; limit: number | null } | null;
	lastActivityAt: number | null;
	can: ("steer" | "resume")[];
	transcript: boolean;
	nested: number;
};

export type SubRun = {
	id: string;
	mode: "single" | "parallel" | "chain" | "workflow";
	fg: boolean;
	state: RunState;
	label: string;
	parent: string | null;
	key: string | null;
	cwd: string | null;
	startedAt: number | null;
	endedAt: number | null;
	deadlineAt: number | null;
	error: string | null;
	can: Action[];
	steps: SubStep[];
};

export type SubRequest = {
	id: string;
	run: string;
	i: number;
	agent: string;
	reason: "need_decision" | "interview_request";
	body: string;
	at: number;
	state: "pending" | "answered" | "expired";
	reply: string | null;
};

export type SubagentsValue = { runs: SubRun[]; requests: SubRequest[] };

export const MAX_RUNS = 30;
export const MAX_STEPS = 16;
export const MAX_REQUESTS = 20;
export const LABEL_MAX = 120;
export const KEY_MAX = 64;
export const ERROR_MAX = 500;
export const TOOL_ARGS_MAX = 200;
export const PROGRESS_MAX = 200;
export const BODY_MAX = 8000;
const NAME_MAX = 120;
const CWD_MAX = 4096;
/** The hub refuses a `subs` op over 256 KiB (§11.2); stay below it with room for the frame. */
export const SUBS_MAX_BYTES = 250 * 1024;

/** Untrusted text for the hub: control and format characters removed, cut to `max`. */
export function cleanText(v: unknown, max: number): string | null {
	if (typeof v !== "string") return null;
	const s = v.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
	return s ? s.slice(0, max) : null;
}

const firstLine = (v: unknown, max: number): string | null => (typeof v === "string" ? cleanText(v.split(/\r?\n/).find((l) => l.trim()) ?? "", max) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const int = (v: unknown): number | null => {
	const n = num(v);
	return n === null ? null : Math.floor(n);
};

const ACTIVE: ReadonlySet<string> = new Set(["queued", "running"]);
export const isActiveState = (s: string) => ACTIVE.has(s);

const RUN_STATES: Record<string, RunState> = {
	queued: "queued",
	running: "running",
	paused: "paused",
	complete: "complete",
	completed: "complete",
	partial: "partial",
	failed: "failed",
	stopped: "stopped",
	rejected: "rejected",
};

/** pi-subagents' run state (`status.json` `state`) → §11.2. Unknown values read as `failed`. */
export const mapRunState = (s: unknown): RunState => typeof s === "string" && Object.hasOwn(RUN_STATES, s) ? RUN_STATES[s] : "failed";

const STEP_STATUSES: Record<string, StepStatus> = {
	pending: "pending",
	queued: "pending",
	running: "running",
	complete: "complete",
	completed: "complete",
	failed: "failed",
	partial: "partial",
	paused: "paused",
	detached: "paused",
	stopped: "stopped",
	rejected: "rejected",
};

/** pi-subagents' step / foreground progress status → §11.2 step status. Unknown values read as `failed`. */
export const mapStepStatus = (s: unknown): StepStatus => typeof s === "string" && Object.hasOwn(STEP_STATUSES, s) ? STEP_STATUSES[s] : "failed";

const ATTENTION: Record<string, Attention> = {
	supervisor_request: "supervisor",
	idle: "idle",
	tool_open_threshold: "tool_open",
	tool_failures: "tool_failures",
	time_threshold: "limit",
	turn_threshold: "limit",
	token_threshold: "limit",
};

/**
 * §11.2 attention of a running step. pi-subagents marks it with `activityState: "needs_attention"`; the reason is
 * the latest needs-attention control event seen for that step (`reason`, when known). Without one: a step blocked
 * in `contact_supervisor` is `supervisor`, one with another tool open is `tool_open`, else `idle`.
 * `active_long_running` is not attention.
 */
export function stepAttention(step: { activityState?: unknown; currentTool?: unknown; status?: unknown }, reason?: string): Attention | null {
	if (step.activityState !== "needs_attention" || mapStepStatus(step.status) !== "running") return null;
	if (step.currentTool === "contact_supervisor") return "supervisor";
	if (reason && Object.hasOwn(ATTENTION, reason)) return ATTENTION[reason];
	return typeof step.currentTool === "string" && step.currentTool ? "tool_open" : "idle";
}

/** `provider/model:thinking` → `model`; the thinking suffix, when there is one, is the fallback level. */
export function splitModel(v: unknown): { model: string | null; thinking: string | null } {
	if (typeof v !== "string" || !v) return { model: null, thinking: null };
	const bare = v.includes("/") ? v.slice(v.indexOf("/") + 1) : v;
	const m = /^(.*):(off|minimal|low|medium|high|xhigh|max)$/.exec(bare);
	return m ? { model: cleanText(m[1], NAME_MAX), thinking: m[2] } : { model: cleanText(bare, NAME_MAX), thinking: null };
}

export type StepContext = {
	/** Latest needs-attention reason by step index. */
	reasons?: Map<number, string>;
	/** Whether `sub_get` can serve this step's session file (the path rule of §11.3). */
	transcript: (sessionFile: unknown) => boolean;
};

/** One `status.json` step (or a foreground progress row) → §11.2 step. */
export function mapStep(s: Any, i: number, ctx: StepContext): SubStep {
	const status = mapStepStatus(s?.status);
	const running = status === "running";
	const m = splitModel(s?.resolvedModel?.model ?? s?.model);
	const req = splitModel(s?.requestedModel);
	const toolName = running ? cleanText(s?.currentTool, NAME_MAX) : null;
	const tokens = s?.tokens;
	return {
		i,
		agent: cleanText(s?.agent, NAME_MAX) ?? "agent",
		label: cleanText(s?.label, LABEL_MAX),
		status,
		model: m.model,
		thinking: cleanText(s?.thinking, 16) ?? m.thinking ?? req.thinking,
		attention: stepAttention(s ?? {}, ctx.reasons?.get(i)),
		tool: toolName ? { name: toolName, args: cleanText(s?.currentToolArgs, TOOL_ARGS_MAX), since: int(s?.currentToolStartedAt) } : null,
		progress: firstLine(s?.progressText, PROGRESS_MAX),
		turns: int(s?.turnCount),
		tools: int(s?.toolCount),
		tokens:
			typeof tokens === "number"
				? { total: int(tokens), window: int(s?.window), limit: int(s?.contextLimit) }
				: tokens && typeof tokens === "object"
					? { total: int(tokens.total), window: int(tokens.window), limit: int(s?.contextLimit) }
					: null,
		lastActivityAt: int(s?.lastActivityAt),
		can: [],
		transcript: ctx.transcript(s?.sessionFile),
		nested: Array.isArray(s?.children) ? s.children.length : 0,
	};
}

const MODES = new Set(["single", "parallel", "chain", "workflow"]);

const record = (v: Any) => v !== null && typeof v === "object" && !Array.isArray(v);
const fields = (v: Any, keys: string[], type: string) => keys.every((key) => v[key] === undefined || (typeof v[key] === type && (type !== "number" || Number.isFinite(v[key]))));
const optionalObject = (v: Any, keys: string[], type: string) => v === undefined || (record(v) && fields(v, keys, type));

/** Validate all fields consumed from a status file. Ignore unknown package fields, never coerce them. */
export function validRunStatus(st: Any): boolean {
	if (!record(st) || !validSubagentId(st.runId) || !MODES.has(st.mode) || typeof st.state !== "string" || !Object.hasOwn(RUN_STATES, st.state)) return false;
	if (!fields(st, ["sessionId", "cwd", "workflowKey", "sessionFile", "parentWorkflowRunId", "bootId", "error"], "string") ||
		!fields(st, ["pid", "startedAt", "endedAt", "lastUpdate", "deadlineAt"], "number") ||
		!optionalObject(st.processTerminal, ["resumeDisposition"], "string") ||
		(st.workflow !== undefined && (!record(st.workflow) || !optionalObject(st.workflow.resource, ["name"], "string")))) return false;
	if (st.steps === undefined) return true;
	if (!Array.isArray(st.steps)) return false;
	return st.steps.slice(0, st.mode === "workflow" ? 64 : MAX_STEPS).every((s: Any) => record(s) && typeof s.status === "string" && Object.hasOwn(STEP_STATUSES, s.status) &&
		fields(s, ["agent", "label", "model", "thinking", "requestedModel", "sessionFile", "runId", "activityState", "currentTool", "currentToolArgs", "progressText"], "string") &&
		fields(s, ["turnCount", "toolCount", "currentToolStartedAt", "contextLimit", "lastActivityAt", "window"], "number") && fields(s, ["stopped"], "boolean") &&
		optionalObject(s.resolvedModel, ["model"], "string") && optionalObject(s.runner, ["type"], "string") &&
		optionalObject(s.processTerminal, ["resumeDisposition"], "string") && optionalObject(s.tokens, ["total", "window"], "number") &&
		(s.children === undefined || Array.isArray(s.children)));
}

function agentsLabel(rows: Any[]): string {
	if (!rows.length) return "subagent";
	const first = rows.slice(0, 3).map((s) => cleanText(s?.agent, 40) ?? "agent").join(", ");
	return (first + (rows.length > 3 ? `, +${rows.length - 3} more` : "")).slice(0, LABEL_MAX);
}

export type RunContext = StepContext & {
	authority?: RemoteAuthority;
	resumeMatches?: (file: string) => boolean;
	waiting?: ReadonlySet<number>;
	/** pi-subagents still says queued/running, but the run's process is gone. */
	lost: boolean;
	/** The workflow root runs in this pi process, so pi-subagents holds its stop controller. */
	workflowInProcess: boolean;
	/** Run id of the newest workflow that lists this run as a child. */
	parent: string | null;
	/** Needs-attention reasons by step index. */
	reasons?: Map<number, string>;
	/** Run label from elsewhere (the launch event), used when the steps carry none. */
	label?: string | null;
};

/** A run's `status.json` → §11.2 run; undefined when it has no valid run id. */
export function runFromStatus(st: Any, ctx: RunContext): SubRun | undefined {
	if (!validRunStatus(st)) return undefined;
	const mode = (MODES.has(st.mode) ? st.mode : "single") as SubRun["mode"];
	const reported = mapRunState(st.state);
	const state: RunState = ctx.lost && isActiveState(reported) ? "lost" : reported;
	const rawSteps: Any[] = mode === "workflow" || !Array.isArray(st.steps) ? [] : st.steps;
	const steps = rawSteps.slice(0, MAX_STEPS).map((s, i) => mapStep(s, i, ctx));
	const terminal = !isActiveState(state) && state !== "lost";
	const resumable = st.processTerminal?.resumeDisposition === undefined || st.processTerminal?.resumeDisposition === "resumable";
	const first = rawSteps[0];
	const label =
		(rawSteps.length === 1 ? (cleanText(first?.label, LABEL_MAX) ?? cleanText(first?.agent, LABEL_MAX)) : null) ??
		cleanText(ctx.label, LABEL_MAX) ??
		(mode === "workflow"
			? (cleanText(st.workflow?.resource?.name, LABEL_MAX) ?? "workflow")
			: agentsLabel(rawSteps));
	const can: Action[] = [];
	const external = (s: Any) => s.runner?.type === "external-cli" || s.runner?.type === "external-job";
	for (const step of steps) {
		const s = rawSteps[step.i];
		if (isActiveState(state) && ["running", "pending"].includes(s.status) && ctx.authority?.steer !== false && !external(s) &&
			s.currentTool !== "contact_supervisor" && step.attention !== "supervisor" && !ctx.waiting?.has(step.i)) step.can.push("steer");
		const disposition = s.processTerminal?.resumeDisposition;
		if (["paused", "complete", "partial", "failed"].includes(state) && ["paused", "complete", "partial", "failed"].includes(step.status) &&
			resumable && (!disposition || disposition === "resumable") && !s.stopped && step.transcript && s.sessionFile.endsWith(".jsonl") && ctx.resumeMatches?.(s.sessionFile) !== false) step.can.push("resume");
		if (state === "lost") { step.transcript = false; step.attention = null; }
	}
	if (steps.some((s) => s.can.includes("steer"))) can.push("steer");
	if (steps.some((s) => s.can.includes("resume"))) can.push("resume");
	const running = rawSteps.slice(0, MAX_STEPS).filter((s) => s.status === "running");
	if (mode !== "workflow" && state === "running" && st.pid > 0 && (running.length ? running.some((s) => !external(s)) : rawSteps.length <= MAX_STEPS && !rawSteps.some(external))) can.push("pause");
	if (ctx.authority?.stop !== false && (mode === "workflow" ? state === "running" && ctx.workflowInProcess : ["running", "queued", "paused"].includes(state))) can.push("stop");

	return {
		id: st.runId,
		mode,
		fg: false,
		state,
		label,
		parent: validSubagentId(ctx.parent) && ctx.parent !== st.runId ? ctx.parent : null,
		key: cleanText(st.workflowKey, KEY_MAX),
		cwd: cleanText(st.cwd, CWD_MAX),
		startedAt: int(st.startedAt),
		endedAt: terminal ? (int(st.endedAt) ?? int(st.lastUpdate)) : null,
		deadlineAt: int(st.deadlineAt),
		error: cleanText(st.error, ERROR_MAX),
		can,
		steps,
	};
}

export type ForegroundCall = {
	id: string;
	/** `subagent` tool arguments (label, agent, cwd). */
	args: Any;
	startedAt: number;
	/** The newest partial-result `details` (mode, progress[]). */
	details: Any;
	cwd: string | null;
};

/** A running foreground `subagent` call → §11.2 run (`fg: true`, `can: []`). */
export function runFromForeground(call: ForegroundCall, ctx: StepContext): SubRun {
	const mode = (MODES.has(call.details?.mode) ? call.details.mode : "single") as SubRun["mode"];
	const progress: Any[] = Array.isArray(call.details?.progress) ? call.details.progress : [];
	const steps = progress.slice(0, MAX_STEPS).map((p, n) => {
		const step = mapStep(p, Number.isSafeInteger(p?.index) && p.index >= 0 ? p.index : n, ctx);
		if (!step.label && progress.length === 1) step.label = cleanText(call.args?.label, LABEL_MAX);
		return step;
	});
	const label =
		cleanText(call.args?.label, LABEL_MAX) ??
		cleanText(call.args?.agent, LABEL_MAX) ??
		agentsLabel(progress);
	return {
		id: call.id,
		mode,
		fg: true,
		state: "running",
		label,
		parent: null,
		key: null,
		cwd: cleanText(call.args?.cwd, CWD_MAX) ?? call.cwd,
		startedAt: call.startedAt,
		endedAt: null,
		deadlineAt: null,
		error: null,
		can: [],
		steps,
	};
}

/** §11.2 order: active runs (queued, running) newest first, then finished by `endedAt` descending; at most 30. */
export function orderRuns(runs: SubRun[]): SubRun[] {
	const active = runs.filter((r) => isActiveState(r.state)).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
	const paused = runs.filter((r) => r.state === "paused").sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
	const done = runs.filter((r) => !isActiveState(r.state) && r.state !== "paused").sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0));
	return [...active, ...paused, ...done].slice(0, MAX_RUNS);
}

/** Newest first, at most 20. */
export const orderRequests = (reqs: SubRequest[]): SubRequest[] => [...reqs].sort((a, b) => b.at - a.at).slice(0, MAX_REQUESTS);

/**
 * The value with its counts capped and its size under SUBS_MAX_BYTES: finished runs go first (oldest), then
 * settled requests, then pending ones.
 */
export function fitValue(v: SubagentsValue): SubagentsValue {
	const runs = orderRuns(v.runs);
	const requests = orderRequests(v.requests);
	const size = () => Buffer.byteLength(JSON.stringify({ t: "subs", subs: { runs, requests } }));
	while (size() > SUBS_MAX_BYTES) {
		const finished = runs.findLastIndex((r) => !isActiveState(r.state) && r.state !== "paused");
		const settled = requests.findLastIndex((r) => r.state !== "pending");
		if (finished >= 0) runs.splice(finished, 1);
		else if (settled >= 0) requests.splice(settled, 1);
		else if (requests.length) requests.pop();
		else if (runs.length) runs.pop();
		else break;
	}
	return { runs, requests };
}

/**
 * What decides whether a change is sent while nobody is watching (§11.3): the runs listed, each run's and step's
 * state, attention and label, and the requests. Everything else (live fields such as the open tool, counts,
 * tokens, progress and lastActivityAt) waits for a viewer; a value that is sent is always sent whole.
 */
export function withoutLiveFields(v: SubagentsValue): unknown {
	return {
		runs: v.runs.map((r) => [r.id, r.state, r.label, r.steps.map((s) => [s.i, s.status, s.attention, s.label])]),
		requests: v.requests,
	};
}

/** Tree summary (§11.2): runs in queued/running that are not workflow roots; steps with attention, pending requests, lost runs. */
export function summarize(v: SubagentsValue | null | undefined): { running: number; attention: number } {
	if (!v) return { running: 0, attention: 0 };
	const running = v.runs.filter((r) => isActiveState(r.state) && r.mode !== "workflow").length;
	const attention =
		v.runs.reduce((n, r) => n + r.steps.filter((s) => s.attention).length + (r.state === "lost" ? 1 : 0), 0) +
		v.requests.filter((q) => q.state === "pending").length;
	return { running, attention };
}

/** The `/rc status` line, or undefined when there are no runs. */
export function agentsStatusLine(v: SubagentsValue | null | undefined): string | undefined {
	if (!v?.runs.length && !v?.requests.some((q) => q.state === "pending")) return undefined;
	const { running, attention } = summarize(v);
	return `Agents: ${running} running${attention ? `, ${attention} need${attention === 1 ? "s" : ""} attention` : ""}`;
}
