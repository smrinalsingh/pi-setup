import { validSubagentId } from "./subagent-links.ts";
import type { EventBus } from "./subagents.ts";

// pi-subagents 0.90's documented host API also knows about restored/nested work and completion
// wakes which were accepted by pi but have not started. Its answer is synchronous, even at the gate.
export const SUBAGENT_LIVENESS = Symbol.for("@agegr/pi-web/session-liveness/v1");
const OBSERVED_START_GRACE_MS = 30_000;

type Session = { id: string; file: string | null };
type Provider = { name: string; sessionId: string; isActive(): boolean };

export function watchSubagentHolds({ events, session, installed, changed, unavailable, now = () => performance.now() }: {
	events: EventBus;
	session(): Session | undefined;
	installed(): boolean;
	changed(): void;
	unavailable(): void;
	now?: () => number;
}) {
	const foreground = new Map<string, number>();
	const asyncRuns = new Map<string, number>();
	const observedCount = () => new Set([...foreground.keys(), ...asyncRuns.keys()]).size;
	const providers = new Map<string, Provider>();
	const globals = globalThis as typeof globalThis & { [SUBAGENT_LIVENESS]?: unknown };
	const registry = {
		version: 1,
		register(provider: Provider) {
			if (provider.name !== "pi-subagents") return () => {};
			providers.set(provider.sessionId, provider);
			changed();
			return () => {
				if (providers.get(provider.sessionId) === provider) {
					providers.delete(provider.sessionId);
					changed();
				}
			};
		},
	};
	if (!globals[SUBAGENT_LIVENESS]) globals[SUBAGENT_LIVENESS] = registry;
	const owns = (id: unknown) => {
		const owner = session();
		return !!owner && typeof id === "string" && (id === owner.id || id === owner.file);
	};
	const off = [
		events.on("task:subagent:lifecycle", event => {
			if (!session() || event?.mode !== "foreground" || !validSubagentId(event.id)) return;
			if (event.status === "started") foreground.set(event.id, now());
			else if (["completed", "failed", "aborted"].includes(event.status)) foreground.delete(event.id);
			changed();
		}),
		events.on("subagent:async-started", event => {
			if (!validSubagentId(event?.id) || !owns(event.sessionId)) return;
			asyncRuns.set(event.id, now());
			changed();
		}),
		events.on("subagent:async-complete", event => {
			const id = event?.runId ?? event?.id;
			if ((event?.sessionId !== undefined && !owns(event.sessionId)) || !asyncRuns.delete(id)) return;
			changed();
		}),
	];
	let warned = false;
	return {
		count(warnMissing = false) {
			const provider = providers.get(session()?.id ?? "");
			if (provider) {
				try {
					if (provider.isActive()) return Math.max(observedCount(), 1);
					// An inactive provider can reconcile missed completion events, but give a newly observed
					// launch time to reach its liveness tracker first.
					const cutoff = now() - OBSERVED_START_GRACE_MS;
					for (const runs of [foreground, asyncRuns]) {
						for (const [id, started] of runs) if (started < cutoff) runs.delete(id);
					}
					return observedCount();
				} catch { warnMissing = true; }
			} else if (!installed()) return observedCount();
			if (warnMissing && !warned) {
				warned = true;
				unavailable();
			}
			return Math.max(observedCount(), 1);
		},
		stop() {
			for (const unsubscribe of off) if (typeof unsubscribe === "function") unsubscribe();
			if (globals[SUBAGENT_LIVENESS] === registry) delete globals[SUBAGENT_LIVENESS];
			providers.clear();
			foreground.clear();
			asyncRuns.clear();
		},
	};
}
