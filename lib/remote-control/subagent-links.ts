// Transcript links to subagent runs (DESIGN.md §11.5): `note` items made from pi-subagents' chat messages get
// `sub: "agent"`, pi-subagents' headline as the title and the run id they are about; `subagent` tool blocks get
// the run id their call returned. No pi imports. Every value here comes from pi-subagents' message details.

type Any = any;

/** The hub's id rule for run and request ids (§11.2); an invalid id in a `subs` value closes the socket. */
export const SUBAGENT_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const validSubagentId = (v: unknown): v is string => typeof v === "string" && SUBAGENT_ID_RE.test(v);

const NOTE_TITLE_MAX = 200;

const isRecord = (v: unknown): v is Record<string, Any> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const RUN_STATUSES = new Set(["completed", "failed", "paused", "stopped"]);

function completionTitle(details: Any): string {
	const runs = isRecord(details) && Array.isArray(details.runs) ? details.runs.filter((r: Any) => isRecord(r) && str(r.agent) && RUN_STATUSES.has(r.status)) : [];
	if (runs.length === 1) return `${runs[0].agent} ${runs[0].status}`;
	if (runs.length > 1) {
		if (runs.every((r: Any) => r.status === "completed")) return `${runs.length} background runs completed`;
		const counts = ["failed", "paused", "stopped"].flatMap((s) => {
			const n = runs.filter((r: Any) => r.status === s).length;
			return n ? [`${n} ${s}`] : [];
		});
		return `${runs.length} background runs finished${counts.length ? ` · ${counts.join(" · ")}` : ""}`;
	}
	return "background run finished";
}

function requestsTitle(details: Any, status: string): string {
	const n = isRecord(details) && Array.isArray(details.requestIds) ? details.requestIds.length : 0;
	return n ? `${n} supervisor ${n === 1 ? "request" : "requests"} ${status}` : `supervisor requests ${status}`;
}

/** Headline (as pi-subagents renders it in the terminal) and run id, by message type. */
const AGENT_NOTES: Record<string, (d: Any) => { title: string; run?: unknown }> = {
	subagent_supervisor_request: (d) => {
		const agent = str(d?.agent);
		const title = !agent
			? "supervisor request"
			: d.reason === "interview_request"
				? `${agent} asks for structured answers`
				: d.reason === "progress_update"
					? `${agent} sent a progress update`
					: `${agent} needs a decision`;
		return { title, run: d?.runId };
	},
	"subagent-supervisor-unanswered": (d) => ({ title: requestsTitle(d, "unanswered") }),
	"subagent-supervisor-blocked": (d) => ({ title: requestsTitle(d, "blocked") }),
	"subagent-notify": (d) => {
		const runs = isRecord(d) && Array.isArray(d.runs) ? d.runs : [];
		return { title: completionTitle(d), run: runs.length === 1 ? runs[0]?.runId : undefined };
	},
	"subagent-completion-unanswered": () => ({ title: "completion results unanswered" }),
	"subagent-completion-unhandled": () => ({ title: "completion results unhandled" }),
	"subagent-wait-subscription": (d) => ({
		title: str(d?.runId) && str(d?.outcome) ? `wait: run ${d.runId} ${d.outcome}` : "wait fired",
		run: d?.runId,
	}),
	"subagent-incremental-child-notify": (d) => ({
		title: str(d?.childKey) && RUN_STATUSES.has(d?.outcome) ? `workflow child ${d.childKey} ${d.outcome}` : "workflow child update",
		run: d?.childRunId ?? d?.runId,
	}),
	"subagent-workflow-result-write-failed": () => ({ title: "workflow result save failed" }),
	"subagent-auto-resume": () => ({ title: "workflow auto-resume failed" }),
	subagent_control_notice: (d) => {
		const ev = isRecord(d?.event) ? d.event : undefined;
		if (!str(ev?.agent) || !str(ev?.type)) return { title: "subagent notice" };
		return { title: ev!.type === "needs_attention" ? `${ev!.agent} needs attention` : `${ev!.agent} ${String(ev!.type).replaceAll("_", " ")}`, run: ev!.runId };
	},
	subagent_steering_notice: (d) => {
		const ok = str(d?.runId) && ["failed", "partial", "recovered"].includes(d?.state);
		return { title: ok ? `steering for run ${d.runId} ${d.state}` : "steering notice", run: d?.runId };
	},
	subagent_watchdog_warning: (d) => ({ title: str(d?.severity) ? `watchdog ${d.severity}` : "watchdog warning", run: d?.runId }),
	subagent_watchdog_clarification: () => ({ title: "watchdog needs clarification" }),
};

/** `{title, run?}` for a pi-subagents message type, or undefined for any other custom message. */
export function agentNoteFields(customType: unknown, details: unknown): { title: string; run?: string } | undefined {
	if (typeof customType !== "string" || !Object.hasOwn(AGENT_NOTES, customType)) return undefined;
	let r: { title: string; run?: unknown };
	try {
		r = AGENT_NOTES[customType](details);
	} catch {
		r = { title: customType };
	}
	const title = r.title.replace(/[\p{Cc}\p{Cf}]+/gu, " ").slice(0, NOTE_TITLE_MAX);
	return validSubagentId(r.run) ? { title, run: r.run } : { title };
}

/** Run id a `subagent` tool call returned (launch, resume, status …), from its result or progress details. */
export function subagentToolRunId(toolName: unknown, details: Any): string | undefined {
	if (toolName !== "subagent" || !isRecord(details)) return undefined;
	const id = details.asyncId ?? details.runId;
	return validSubagentId(id) ? id : undefined;
}
