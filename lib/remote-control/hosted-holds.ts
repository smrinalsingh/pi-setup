import type { IdleCompactionState } from "../idle-compact/state.ts";

export const HOSTED_HOLDS = "holds";
export const HOSTED_ACTIVITY = "activity";
export const SUBAGENT_HOLDS_UNAVAILABLE = "subagent-holds-unavailable";

export type Holds = { busy: boolean; dialog: boolean; shells: number; subagents: number; idleCompact: IdleCompactionState };

export class HostedHolds {
	private previous?: string;

	report(holds: Holds, send: (frame: object) => void): void {
		const key = JSON.stringify(holds);
		if (key === this.previous) return;
		this.previous = key;
		send({ t: HOSTED_HOLDS, ...holds });
	}
}
