import { randomUUID } from "node:crypto";
import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { hasCompactableHistory } from "./preflight.ts";
import { acceptSummary, type AnthropicBody, captureBody, inputTokens, providerError, replayBody, summarize, type Summary } from "./replay.ts";
import { compactedNotice, formatTokens, type IdleCompactionEnd, markIdleCompaction } from "./quiet.ts";
import { type Settings, tokenFloor } from "./settings.ts";
import type { IdleCompactionState } from "./state.ts";

const MINUTE = 60_000;
const LATE_GRACE = 4 * MINUTE;
const REQUEST_TIMEOUT = 300_000;

export interface Clock {
	now(): number;
	after(ms: number, fire: () => void): () => void;
}
export const clock: Clock = {
	now: Date.now,
	after(ms, fire) {
		const timer = setTimeout(fire, ms);
		timer.unref();
		return () => clearTimeout(timer);
	},
};

type Capture = { model: Model<Api>; requestLeaf: string | null; body: AnthropicBody; requestedAt: number };
type Response = Capture & { timestamp: number; tokens: number };
type Attempt = { sent: boolean; finished?: true };
type Replay = Attempt & {
	model: Model<Api>; leaf: string; requestedAt: number; latest: number; body?: AnthropicBody;
	controller: AbortController; cancelTimeout: () => void;
};
type Commit = {
	id: string; leaf: string; attempt: Attempt; release: (end: IdleCompactionEnd) => void; abort: () => void; summary: Summary;
	cancelled?: string; abortRequested?: true; supplied?: { text: string; firstKeptEntryId: string };
};
type Result = { state: "committed"; before: number; after: number; cacheRatio: number }
	| { state: "not armed" | "not committed"; reason: string; cacheRatio?: number };
type SpendState = { mutedReason?: string; failures: number; blockedModels: Map<string, string> };

const modelKey = (m: Model<Api>) => JSON.stringify([m.api, m.provider, m.id]);
const sameModel = (a: Model<Api> | undefined, b: Model<Api>) => !!a && modelKey(a) === modelKey(b) && a.baseUrl === b.baseUrl;
const matchesReply = (message: AssistantMessage, model: Model<Api>) =>
	message.api === model.api && message.provider === model.provider && message.model === model.id;

/** Spend limits survive reload/resume; positive cache evidence and bodies never do. */
function sessionSpend(sessionId: string): SpendState {
	const key = Symbol.for("pi-setup.idle-compact.spend.v1");
	const globals = globalThis as typeof globalThis & Record<symbol, Map<string, SpendState> | undefined>;
	const sessions = globals[key] ??= new Map();
	let spend = sessions.get(sessionId);
	if (!spend) sessions.set(sessionId, spend = { failures: 0, blockedModels: new Map() });
	return spend;
}

export function allowedMode(mode: string, child: boolean): boolean {
	return !child && (mode === "tui" || mode === "rpc");
}

export class IdleCompactor {
	readonly sessionId: string;
	settings: Settings;
	lastResult?: Result;
	private readonly manager: ExtensionContext["sessionManager"];
	private readonly time: Clock;
	private readonly spend: SpendState;
	private readonly getPiSettings: ExtensionAPI["getSettings"];
	private readonly committed: (requestId: string, text: string) => void;
	private readonly stateChanged: (state: IdleCompactionState) => void;
	private reportedState: IdleCompactionState = null;
	private ownerActivityAt = -Infinity;
	private capture?: Capture;
	private response?: Response;
	private captureReason?: string;
	private oneHourModel?: Model<Api>;
	private timer?: { cancel: () => void; deadline: number; latest: number };
	private replay?: Replay;
	private commit?: Commit;
	private dialogs = 0;
	private closed = false;

	constructor(ctx: ExtensionContext, settings: Settings, time: Clock, getPiSettings: ExtensionAPI["getSettings"],
		committed: (requestId: string, text: string) => void, stateChanged: (state: IdleCompactionState) => void) {
		this.manager = ctx.sessionManager;
		this.sessionId = this.manager.getSessionId();
		this.settings = settings;
		this.time = time;
		this.spend = sessionSpend(this.sessionId);
		this.getPiSettings = getPiSettings;
		this.committed = committed;
		this.stateChanged = stateChanged;
	}

	private announceState() {
		const state = this.closed ? null : this.replay || this.commit ? "running" : this.timer ? "armed" : null;
		if (state !== this.reportedState) {
			this.reportedState = state;
			try { this.stateChanged(state); } catch { /* An observer must not interrupt compaction. */ }
		}
	}

	get deadline() { return this.timer?.deadline; }
	get latest() { return this.timer?.latest ?? this.replay?.latest; }
	get mutedReason() { return this.spend.mutedReason; }
	modelBlocked(model: Model<Api> | undefined) { return model && this.spend.blockedModels.get(modelKey(model)); }

	private sameSession(ctx: ExtensionContext) {
		return !this.closed && ctx.sessionManager === this.manager && this.manager.getSessionId() === this.sessionId;
	}

	captureRequest(payload: unknown, ctx: ExtensionContext): void {
		const requestedAt = this.time.now();
		this.capture = this.response = undefined;
		this.captureReason = undefined;
		if (!this.sameSession(ctx) || ctx.isIdle() || this.inactiveReason(ctx)) return;
		try {
			const model = ctx.model;
			const body = captureBody(payload, model);
			if (typeof body === "string") this.captureReason = body;
			else if (model) this.capture = { model, body, requestedAt, requestLeaf: this.manager.getLeafId() };
		} catch { this.captureReason = "request shape not supported"; }
	}

	private observeUsage(model: Model<Api>, usage: Usage | undefined, tokens: number | undefined, establish: boolean) {
		const reason = tokens === undefined || !usage ? "cache usage could not be read" :
			usage.cacheWrite > 0 && usage.cacheWrite1h !== usage.cacheWrite ? "a cache write was not one-hour" : undefined;
		if (reason) this.spend.blockedModels.set(modelKey(model), this.modelBlocked(model) ?? reason);
		else if (establish && usage && usage.cacheWrite > 0) this.oneHourModel = model;
	}

	responseEnded(message: AssistantMessage, ctx: ExtensionContext): void {
		if (!this.sameSession(ctx)) return;
		const capture = this.capture;
		this.capture = this.response = undefined;
		const usage = message.usage;
		const tokens = inputTokens(usage);
		if (ctx.model?.api === "anthropic-messages" && matchesReply(message, ctx.model)) this.observeUsage(ctx.model, usage, tokens, true);
		if (!capture) return;
		if (!matchesReply(message, capture.model)) this.captureReason = "reply used a different model";
		else if (message.stopReason !== "stop") this.captureReason = "the turn did not finish normally";
		else if (tokens === undefined || !(usage.cacheRead || usage.cacheWrite)) this.captureReason = "the reply did not use the prompt cache";
		else this.response = { ...capture, tokens, timestamp: message.timestamp };
	}

	settled(ctx: ExtensionContext, aborted: boolean): void {
		const response = this.response;
		this.response = this.capture = undefined;
		this.timer?.cancel();
		this.timer = undefined;
		const reason = this.ineligible(ctx) ?? (aborted ? "the turn was aborted" : undefined) ??
			(this.commit || this.replay ? "another idle attempt is in progress" : undefined) ??
			(!response ? this.captureReason ?? "no supported request captured" : undefined);
		this.captureReason = undefined;
		if (reason || !response) return this.record("not armed", reason ?? "no supported request captured");
		if (!sameModel(ctx.model, response.model)) return this.record("not armed", "the model changed");
		if (!sameModel(this.oneHourModel, response.model)) return this.record("not armed", "no one-hour cache write seen");
		const floor = tokenFloor(this.settings, response.model.contextWindow);
		if (response.tokens < floor) return this.record("not armed", `below the floor (${formatTokens(response.tokens)} of ${formatTokens(floor)})`);
		// Only `custom` metadata is invisible on both sides of the saved assistant reply.
		const leaf = this.manager.getLeafEntry();
		const assistant = this.skipCustom(leaf);
		if (!leaf || assistant?.type !== "message" || assistant.message.role !== "assistant" ||
			assistant.message.timestamp !== response.timestamp) return this.record("not armed", "another entry followed the reply");
		let parentId = assistant.parentId;
		while (parentId !== response.requestLeaf && parentId !== null) {
			const parent = this.manager.getEntry(parentId);
			if (parent?.type !== "custom") break;
			parentId = parent.parentId;
		}
		if (parentId !== response.requestLeaf) return this.record("not armed", "another entry preceded the reply");
		const deadline = response.requestedAt + this.settings.afterMinutes * MINUTE;
		const latest = deadline + LATE_GRACE;
		if (this.time.now() > latest) return this.record("not armed", this.lateReason(response.requestedAt));
		this.schedule(ctx, response, leaf.id, deadline, latest);
	}

	private schedule(ctx: ExtensionContext, response: Response, leaf: string, deadline: number, latest: number): void {
		this.timer = { deadline, latest, cancel: this.time.after(Math.max(0, deadline - this.time.now()), () => {
			this.timer = undefined;
			const now = this.time.now(), quietAt = this.ownerActivityAt + MINUTE;
			if (now < quietAt && now < latest) return this.schedule(ctx, response, leaf, Math.min(quietAt, latest), latest);
			if (now < quietAt) return this.record("not committed", this.lateReason(response.requestedAt));
			this.dispatch(ctx, response, leaf, latest);
		}) };
		this.announceState();
	}

	private skipCustom(entry: ReturnType<ExtensionContext["sessionManager"]["getLeafEntry"]>) {
		while (entry?.type === "custom" && entry.parentId !== null) entry = this.manager.getEntry(entry.parentId);
		return entry;
	}

	private record(state: "not armed" | "not committed", reason: string, cacheRatio?: number) {
		this.lastResult = { state, reason, cacheRatio };
		this.announceState();
	}

	disarm(reason: string, owner = true): void {
		this.capture = this.response = undefined;
		this.captureReason = reason;
		if (this.timer) {
			this.timer.cancel();
			this.timer = undefined;
			this.record("not armed", reason);
		}
		this.stopAttempt(reason, owner);
		this.announceState();
	}

	ownerActivity(): void {
		this.ownerActivityAt = this.time.now();
		this.stopAttempt("cancelled by your input", true);
	}

	private stopAttempt(reason: string, owner: boolean): void {
		if (this.replay) this.stopReplay(this.replay, reason, owner);
		const commit = this.commit;
		if (commit && !commit.abortRequested) {
			commit.abortRequested = true;
			commit.cancelled ??= reason;
			this.finishAttempt(commit.attempt, commit.cancelled, owner);
			try { commit.abort(); } catch { /* The matching before-compaction hook still cancels. */ }
		}
	}

	modelChanged(): void {
		this.oneHourModel = undefined;
		this.disarm("cancelled by a model change");
	}

	dialog(open: boolean): void {
		this.dialogs = Math.max(0, this.dialogs + (open ? 1 : -1));
		if (open) this.disarm("a dialog opened");
	}

	close(): string | undefined {
		this.closed = true;
		this.disarm("cancelled by session shutdown");
		this.commit?.release("closed");
		return this.commit?.id;
	}

	compactionEnded(): void {
		// The native end events do not identify a request. Our callbacks handle our attempt.
		if (!this.commit) this.disarm("another compaction ran");
	}

	private inactiveReason(ctx: ExtensionContext): string | undefined {
		if (!this.settings.enabled) return "disabled in settings";
		return this.mutedReason ?? this.modelBlocked(ctx.model);
	}

	private ineligible(ctx: ExtensionContext, model?: Model<Api>, leaf?: string, checkIdle = true): string | undefined {
		if (!this.sameSession(ctx)) return "the session changed";
		if (leaf !== undefined && this.manager.getLeafId() !== leaf) return "another entry followed the reply";
		if (checkIdle && !ctx.isIdle()) return "the session is not idle";
		if (ctx.hasPendingMessages()) return "messages are queued";
		if (this.dialogs) return "a dialog is open";
		if (model && !sameModel(ctx.model, model)) return "the model changed";
		return this.inactiveReason(ctx);
	}

	private lateReason(requestedAt: number) { return `too late (${Math.floor((this.time.now() - requestedAt) / MINUTE)} min)`; }

	private dispatch(ctx: ExtensionContext, { model, body, requestedAt }: Response, leaf: string, latest: number): void {
		const reason = this.time.now() > latest ? this.lateReason(requestedAt) : this.ineligible(ctx, model, leaf);
		if (reason) return this.record("not committed", reason);
		if (!hasCompactableHistory(this.manager, model, this.getPiSettings)) return this.record("not committed", "nothing to compact yet");
		const replay: Replay = { model, body, leaf, requestedAt, latest, sent: false, controller: new AbortController(),
			cancelTimeout: this.time.after(REQUEST_TIMEOUT, () => this.stopReplay(replay, "timed out", false, ctx)) };
		this.replay = replay;
		this.announceState();
		this.beginReplay(ctx, replay);
	}

	private beginReplay(ctx: ExtensionContext, replay: Replay) {
		const { model, controller } = replay;
		try {
			void summarize(ctx.modelRegistry, model, this.sessionId, controller.signal, actualModel => {
				controller.signal.throwIfAborted();
				const reason = this.time.now() > replay.latest ? this.lateReason(replay.requestedAt) :
					!sameModel(actualModel, model) ? "the replay route changed" : this.ineligible(ctx, model, replay.leaf);
				if (reason || !replay.body) {
					this.stopReplay(replay, reason ?? "no replay body available", false, ctx);
					throw new Error("Idle compaction did not dispatch");
				}
				const body = replayBody(replay.body);
				replay.body = undefined;
				replay.sent = true;
				return body;
			}).then(reply => this.replayReply(ctx, replay, reply)).catch(error => this.stopReplay(replay, providerError(error), false, ctx));
		} catch (error) { this.stopReplay(replay, providerError(error), false, ctx); }
	}

	private detachReplay(replay: Replay) {
		if (this.replay !== replay) return false;
		this.replay = undefined;
		replay.body = undefined;
		replay.cancelTimeout();
		return true;
	}

	private stopReplay(replay: Replay, reason: string, owner: boolean, ctx?: ExtensionContext) {
		if (!this.detachReplay(replay)) return;
		replay.controller.abort();
		this.finishAttempt(replay, reason, owner, ctx);
		this.announceState();
	}

	private replayReply(ctx: ExtensionContext, replay: Replay, reply: AssistantMessage) {
		const active = this.detachReplay(replay);
		const tokens = inputTokens(reply.usage);
		const ratio = tokens === undefined ? undefined : reply.usage.cacheRead / tokens;
		if (replay.sent) {
			this.observeUsage(replay.model, reply.usage, tokens, false);
			if (ratio !== undefined && ratio < 0.8) {
				const miss = "the summary request did not read the prompt cache";
				this.mute(ctx, miss);
				if (this.sameSession(ctx)) {
					this.disarm(miss);
					this.record("not committed", miss, ratio);
				}
				replay.finished = true;
				this.announceState();
				return;
			}
		}
		if (!active) return;
		if (!replay.sent) return this.finishAttempt(replay, providerError(reply.errorMessage), false, ctx);
		const summary = acceptSummary(reply, ratio);
		if (typeof summary === "string") return this.finishAttempt(replay, summary, false, ctx, ratio);
		const reason = this.ineligible(ctx, replay.model, replay.leaf);
		if (reason) return this.finishAttempt(replay, reason, false, ctx, ratio);
		this.startCommit(ctx, replay, summary);
	}

	private mute(ctx: ExtensionContext, reason: string) {
		if (this.mutedReason) return;
		this.spend.mutedReason = reason;
		if (this.sameSession(ctx)) ctx.ui.notify(`Idle compaction is off for this session: ${reason}.`, "info");
	}

	private finishAttempt(attempt: Attempt, reason: string, owner: boolean, ctx?: ExtensionContext, cacheRatio?: number) {
		if (attempt.finished) return;
		attempt.finished = true;
		if (!this.closed) this.record("not committed", reason, cacheRatio);
		if (attempt.sent && owner) this.spend.failures = 0;
		else if (attempt.sent && ++this.spend.failures >= 2 && ctx) this.mute(ctx, `two attempts did not commit (last: ${reason})`);
	}

	private startCommit(ctx: ExtensionContext, attempt: Replay, summary: Summary) {
		const id = `idle-compact:${randomUUID()}`;
		const release = markIdleCompaction(this.manager, this.sessionId, id);
		const commit: Commit = { id, leaf: attempt.leaf, attempt, abort: () => ctx.abort(), release, summary };
		this.commit = commit;
		const clear = () => {
			release("ended");
			if (this.commit === commit) this.commit = undefined;
			this.announceState();
		};
		const fail = (error: Error) => {
			clear();
			const reason = /^(Nothing to compact|Already compacted)/i.test(error.message) ? "nothing to compact" :
				/^Compaction cancelled/i.test(error.message) ? commit.cancelled ?? "native compaction cancelled" : "native compaction failed";
			this.finishAttempt(attempt, reason, false, ctx, summary.cacheRatio);
		};
		try {
			ctx.compact({
				customInstructions: id,
				onError: fail,
				onComplete: result => {
					try {
						if (!commit.supplied || result.summary !== commit.supplied.text || result.firstKeptEntryId !== commit.supplied.firstKeptEntryId) {
							const reason = "another extension replaced the summary";
							this.mute(ctx, reason);
							this.finishAttempt(attempt, reason, false, ctx, summary.cacheRatio);
							return;
						}
						if (!this.sameSession(ctx) || this.commit !== commit) return;
						attempt.finished = true;
						this.spend.failures = 0;
						const before = result.tokensBefore, after = result.estimatedTokensAfter ?? ctx.getContextUsage()?.tokens;
						if (after == null) return;
						this.lastResult = { state: "committed", before, after, cacheRatio: summary.cacheRatio };
						const notice = compactedNotice(before, after);
						this.committed(id, notice);
						if (ctx.mode === "tui") ctx.ui.notify(notice, "info");
					} finally { clear(); }
				},
			});
		} catch (error) { fail(error instanceof Error ? error : new Error()); }
	}

	beforeCompact(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
		const commit = this.commit;
		if (!commit || event.customInstructions !== commit.id) {
			this.disarm("another compaction started");
			return;
		}
		if (commit.cancelled) return { cancel: true };
		const problem = this.ineligible(ctx, undefined, commit.leaf, false);
		if (problem || commit.supplied || event.reason !== "manual" || event.signal.aborted) {
			commit.cancelled = problem ?? "native compaction cancelled";
			return { cancel: true };
		}
		try {
			const { firstKeptEntryId, tokensBefore, fileOps } = event.preparation;
			const modified = new Set([...fileOps.written, ...fileOps.edited]);
			const readFiles = [...fileOps.read].filter(path => !modified.has(path)).sort();
			const modifiedFiles = [...modified].sort();
			// The public package does not export pi's file-list formatter.
			let text = commit.summary.text;
			if (readFiles.length) text += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
			if (modifiedFiles.length) text += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
			commit.supplied = { text, firstKeptEntryId };
			return { compaction: { firstKeptEntryId, tokensBefore, summary: text, usage: commit.summary.usage, details: { readFiles, modifiedFiles } } };
		} catch {
			commit.cancelled = "could not prepare the compaction summary";
			return { cancel: true };
		}
	}
}
