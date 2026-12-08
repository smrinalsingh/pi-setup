const QUIET_KEY = Symbol.for("pi-setup.idle-compact.v1");
export const IDLE_COMPACTION_COMMITTED = "idle-compact:committed";

export type IdleCompactionEnd = "ended" | "closed";
type IdleCompactionAttempt = { requestId: string; sessionId: string; finished: Promise<IdleCompactionEnd> };
function attempts(): WeakMap<object, IdleCompactionAttempt> {
	const globals = globalThis as typeof globalThis & { [QUIET_KEY]?: WeakMap<object, IdleCompactionAttempt> };
	return globals[QUIET_KEY] ??= new WeakMap();
}

/** Only the owning callback (or teardown) can end this attempt. Pi's end events have no request ID. */
export function markIdleCompaction(manager: object, sessionId: string, requestId: string): (end: IdleCompactionEnd) => void {
	const { promise: finished, resolve } = Promise.withResolvers<IdleCompactionEnd>();
	const attempt = { requestId, sessionId, finished };
	attempts().set(manager, attempt);
	return end => {
		if (attempts().get(manager) === attempt) attempts().delete(manager);
		resolve(end);
	};
}

export function idleCompactionAttempt(manager: object, sessionId: string): IdleCompactionAttempt | undefined {
	const attempt = attempts().get(manager);
	if (attempt?.sessionId === sessionId) return attempt;
}

export function formatTokens(tokens: number): string {
	return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : String(tokens);
}

export function compactedNotice(before: number, after: number): string {
	return `Compacted while idle, before the prompt cache expired (${formatTokens(before)} → ${formatTokens(after)} tokens). The full history is still in the session file.`;
}
