// Session activity mirrored into `state` ops: status, waiting, queued, and remote compaction requests
// (DESIGN.md §5.1, §6.3, §8.5). No pi imports.
import type { Waiting } from "./waiting.ts";

export type SessionStatus = "idle" | "working" | "waiting" | "compacting";

/** A terminal dialog wins over compaction, which wins over a running agent. */
export function deriveStatus(a: { waiting: boolean; compacting: boolean; running: boolean }): SessionStatus {
	if (a.waiting) return "waiting";
	if (a.compacting) return "compacting";
	return a.running ? "working" : "idle";
}

const COMPACTION_FAILED_PREFIX = /^Compaction failed:\s*/;

/**
 * Every method takes one pi event and returns the `state` fields to send. The status after a dialog or a
 * compaction is derived again from what is still going on, so it lands on the right one of the four values.
 */
export class Activity {
	running = false;
	normalCompacting = false;
	private quietCompactionId?: string;

	get compacting() { return this.normalCompacting || this.quietCompactionId !== undefined; }
	waiting: Waiting | null = null;
	/** Queued steering and follow-up messages (§5.1 `queued`). */
	queued = 0;
	compactRequest: { resolve: (v: object) => void; reject: (err: Error) => void } | undefined;

	status(): SessionStatus {
		return deriveStatus({ waiting: !!this.waiting, compacting: this.normalCompacting, running: this.running });
	}

	agentStart() {
		this.running = true;
		return { status: this.status() };
	}

	/** `agent_settled`. pi has no queue left unless `hasPending`. */
	agentSettled(hasPending: boolean) {
		this.running = false;
		if (!hasPending) this.queued = 0;
		return { status: this.status(), queued: this.queued };
	}

	promptStart(waiting: Waiting) {
		this.waiting = waiting;
		return { status: this.status(), waiting };
	}

	promptEnd() {
		this.waiting = null;
		return { status: this.status(), waiting: null };
	}

	/** `input` event. Counted when pi will queue it; undefined when nothing changed. */
	input(streamingBehavior: string | undefined) {
		if (!streamingBehavior) return undefined;
		this.queued++;
		return { queued: this.queued };
	}

	/**
	 * A user message starts (a queued one is being delivered), or a turn ended. pi only says whether anything is
	 * still queued, so an input that another extension handled (counted, never delivered) is corrected here
	 * once the queue is empty.
	 */
	userMessageStart(hasPending: boolean) {
		return this.setQueued(hasPending ? Math.max(0, this.queued - 1) : 0);
	}

	turnEnd(hasPending: boolean) {
		return hasPending ? undefined : this.setQueued(0);
	}

	setQueued(n: number) {
		if (n === this.queued) return undefined;
		this.queued = n;
		return { queued: n };
	}

	/**
	 * A remote `compact` (or `/compact`). Settles as soon as compaction has started, since a summary can take
	 * longer than the hub's command timeout; an error before that rejects it. One at a time. `start` gets a
	 * callback for pi's onComplete (no error) and onError.
	 */
	requestCompaction(start: (settle: (err?: Error) => void) => void): Promise<object> {
		if (this.compacting || this.compactRequest) return Promise.reject(new Error("compaction already in progress"));
		return new Promise((resolve, reject) => {
			const request = { resolve, reject };
			this.compactRequest = request;
			try {
				start((err) => this.settleRequest(request, err));
			} catch (err) {
				this.settleRequest(request, err as Error);
			}
		});
	}

	settleRequest(request: Activity["compactRequest"], err?: Error) {
		if (!request || this.compactRequest !== request) return;
		this.compactRequest = undefined;
		if (err) request.reject(err);
		else request.resolve({});
	}

	/** `session_before_compact` (manual or automatic). */
	compactionStart() {
		this.normalCompacting = true;
		this.settleRequest(this.compactRequest);
		return { status: this.status() };
	}

	quietCompactionStart(id: string) { this.quietCompactionId = id; }

	quietCompactionEnd(id: string) {
		if (this.quietCompactionId === id) this.quietCompactionId = undefined;
	}

	/** `session_compact` has no attempt ID and must not clear quiet state. */
	compactionEnd() {
		this.normalCompacting = false;
		return { status: this.status() };
	}

	/** Failures before the start are the request's error reply; cancelled ones have no error message. */
	compactionFailed(errorMessage: string | undefined) {
		const started = this.normalCompacting;
		const state = this.compactionEnd();
		const note = started && errorMessage ? errorMessage.replace(COMPACTION_FAILED_PREFIX, "") || errorMessage : undefined;
		return { state, note };
	}
}
