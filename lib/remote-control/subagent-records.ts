// What pi-subagents recorded in this session's branch (DESIGN.md §11.3): the runs its `subagent` tool results and
// completion notices name, its supervisor requests (`subagent_supervisor_request` messages) and the replies it
// journaled (`subagent_supervisor_reply` entries). Scanned incrementally like the transcript's entry scan.
// No pi imports.
import { agentNoteFields, validSubagentId } from "./subagent-links.ts";
import { BODY_MAX, cleanText, isActiveState, type RunState, type SubRequest } from "./subagent-runs.ts";

type Any = any;

/** Run ids remembered from the branch, newest kept. */
export const MAX_RECORDED_RUNS = 200;
const MAX_REQUESTS_KEPT = 100;

type Request = Omit<SubRequest, "state" | "reply"> & { reply: string | null; expired: boolean };

const isRecord = (v: unknown): v is Record<string, Any> => !!v && typeof v === "object" && !Array.isArray(v);

/** The custom message a branch entry holds (a `custom_message` entry, or a `message` entry with role `custom`). */
function customMessageOf(e: Any): { customType: unknown; details: unknown; ts: number } | undefined {
	const ts = (m: Any) => (typeof m?.timestamp === "number" ? m.timestamp : typeof e?.timestamp === "string" ? Date.parse(e.timestamp) || 0 : 0);
	if (e?.type === "custom_message") return { customType: e.customType, details: e.details, ts: ts(e) };
	if (e?.type === "message" && e.message?.role === "custom") return { customType: e.message.customType, details: e.message.details, ts: ts(e.message) };
	return undefined;
}

export class SessionRecords {
	/** Run ids in the order first seen (oldest first). */
	runs: string[] = [];
	runSet = new Set<string>();
	/** Branch entry carrying each run id; the on-disk row must carry it too. */
	witnesses = new Map<string, string>();
	private entryId?: string;
	requests = new Map<string, Request>();
	lastId: string | undefined;

	reset(): void {
		this.runs = [];
		this.runSet.clear();
		this.witnesses.clear();
		this.requests.clear();
		this.lastId = undefined;
	}

	addRun(id: unknown): void {
		if (!validSubagentId(id)) return;
		if (typeof this.entryId === "string") this.witnesses.set(id, this.entryId);
		if (this.runSet.has(id)) return;
		this.runSet.add(id);
		this.runs.push(id);
		if (this.runs.length > MAX_RECORDED_RUNS) {
			const old = this.runs.shift()!;
			this.runSet.delete(old); this.witnesses.delete(old);
		}
	}

	/** Reads entries appended since the last call (the whole branch after a reset or a branch change). */
	scan(branch: Any[]): void {
		let from = 0;
		if (this.lastId !== undefined) {
			from = branch.findLastIndex((e) => e?.id === this.lastId) + 1;
			if (!from) this.reset();
		}
		for (let i = from; i < branch.length; i++) this.entry(branch[i]);
		this.lastId = branch.at(-1)?.id;
	}

	entry(e: Any): void {
		this.entryId = e?.id;
		if (e?.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "subagent") {
			const d = e.message.details;
			if (isRecord(d)) {
				this.addRun(d.asyncId);
				this.addRun(d.runId);
			}
			return;
		}
		if (e?.type === "custom" && e.customType === "subagent_supervisor_reply") return this.reply(e.data);
		const m = customMessageOf(e);
		if (!m) return;
		this.addRun(agentNoteFields(m.customType, m.details)?.run);
		if ((m.customType === "subagent-supervisor-unanswered" || m.customType === "subagent-supervisor-blocked") && isRecord(m.details) && Array.isArray(m.details.requestIds)) {
			for (const id of m.details.requestIds) { const r = this.requests.get(id); if (r) r.expired = true; }
		}
		if (m.customType === "subagent-notify" && isRecord(m.details) && Array.isArray(m.details.runs)) {
			for (const r of m.details.runs) {
				this.addRun(r?.runId);
				if (Array.isArray(r?.childRuns)) for (const c of r.childRuns) this.addRun(c?.runId);
			}
		} else if (m.customType === "subagent_supervisor_request") {
			this.request(m.details, m.ts);
		}
	}

	request(d: Any, ts: number): void {
		if (!isRecord(d) || d.expectsReply === false) return;
		const id = d.requestId ?? d.id;
		if (!validSubagentId(id) || !validSubagentId(d.runId) || this.requests.has(id)) return;
		const reason = d.reason === "interview_request" ? "interview_request" : d.reason === "need_decision" || d.reason === undefined ? "need_decision" : undefined;
		if (!reason) return;
		this.requests.set(id, {
			id,
			run: d.runId,
			i: Number.isSafeInteger(d.childIndex) && d.childIndex >= 0 ? d.childIndex : 0,
			agent: cleanText(d.agent, 120) ?? "agent",
			reason,
			body: reason === "interview_request" ? interviewBody(d.requestBody, d.interview) : cleanBody(d.requestBody),
			expired: false,
			at: ts,
			reply: null,
		});
		this.addRun(d.runId);
		while (this.requests.size > MAX_REQUESTS_KEPT) this.requests.delete(this.requests.keys().next().value!);
	}

	reply(d: Any): void {
		if (!isRecord(d) || !validSubagentId(d.requestId) || typeof d.message !== "string") return;
		const r = this.requests.get(d.requestId);
		if (r && r.run === d.runId) r.reply = cleanBody(d.message);
	}

	/** Only an independently owned run has requests. The package renews deadlines; a timestamp is not an expiry. */
	requestList(runState: (id: string) => RunState | undefined): SubRequest[] {
		return [...this.requests.values()].flatMap(({ expired, ...r }) => {
			const rs = runState(r.run);
			if (!rs) return [];
			return [{ ...r, state: r.reply !== null ? "answered" : expired || !isActiveState(rs) ? "expired" : "pending" }];
		});
	}
}

/** Request and reply text: control characters other than line breaks and tabs removed, cut to 8000. */
export function cleanBody(v: unknown): string {
	if (typeof v !== "string") return "";
	return v.replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "").slice(0, BODY_MAX);
}

/** The package accepts arbitrary JSON as an interview. Render it as bounded plain text, not executable markup. */
function interviewBody(message: unknown, interview: unknown): string {
	let questions = "";
	let nodes = 0;
	const visit = (v: unknown, depth: number, key = "") => {
		if (depth > 5 || ++nodes > 160 || questions.length >= BODY_MAX) return;
		if (depth === 5 && typeof v === "object") return;
		if (Array.isArray(v)) {
			for (const child of v.slice(0, 40)) visit(child, depth + 1);
		} else if (isRecord(v)) {
			for (const k in v) {
				if (nodes >= 160 || questions.length >= BODY_MAX) break;
				if (Object.hasOwn(v, k)) visit(v[k], depth + 1, k);
			}
		} else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
			questions += (questions ? "\n" : "") + (key ? cleanBody(key.slice(0, 64)) + ": " : "") + cleanBody(String(v).slice(0, BODY_MAX - questions.length));
		}
	};
	visit(interview, 0);
	const body = cleanBody(message);
	if (!questions) return body;
	return [body.slice(0, Math.max(BODY_MAX / 2, BODY_MAX - questions.length - 2)), questions].filter(Boolean).join("\n\n").slice(0, BODY_MAX);
}
