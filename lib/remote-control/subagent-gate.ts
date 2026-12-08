// When a `subs` op is sent (DESIGN.md §11.3): at most one per second, only when the value changed, and with no
// viewers only for changes outside the live fields. No pi imports.
import type { Timers } from "./stream.ts";
import { type SubagentsValue, withoutLiveFields } from "./subagent-runs.ts";

export const SUBS_MIN_INTERVAL_MS = 1000;

export type SubsGateOptions = {
	send: (subs: SubagentsValue | null) => void;
	viewers: () => number;
	timers: Timers;
	interval?: number;
};

export class SubsGate {
	opts: SubsGateOptions;
	interval: number;
	lastAt = -Infinity;
	/** What was last sent, whole and without live fields; undefined before the first send on this connection. */
	sentFull: string | undefined;
	sentCore: string | undefined;
	latest: SubagentsValue | null | undefined;
	timer: unknown;

	constructor(opts: SubsGateOptions) {
		this.opts = opts;
		this.interval = opts.interval ?? SUBS_MIN_INTERVAL_MS;
	}

	/** A new connection: the next offer is sent at once, whatever was sent before. */
	reset(): void {
		this.cancel();
		this.lastAt = -Infinity;
		this.sentFull = this.sentCore = undefined;
		this.latest = undefined;
	}

	cancel(): void {
		if (this.timer !== undefined) this.opts.timers.clearTimeout(this.timer);
		this.timer = undefined;
	}

	/** The current value; sent now, later (throttled), or not at all (unchanged for the current audience). */
	offer(v: SubagentsValue | null): void {
		this.latest = v;
		if (!this.changed(v)) return;
		const wait = this.lastAt + this.interval - this.opts.timers.now();
		if (wait <= 0) return this.emit();
		if (this.timer === undefined) {
			this.timer = this.opts.timers.setTimeout(() => {
				this.timer = undefined;
				if (this.latest !== undefined && this.changed(this.latest)) this.emit();
			}, wait);
		}
	}

	changed(v: SubagentsValue | null): boolean {
		const full = JSON.stringify(v);
		if (full === this.sentFull) return false;
		if (this.sentFull === undefined || v === null || this.opts.viewers() > 0) return true;
		return JSON.stringify(withoutLiveFields(v)) !== this.sentCore;
	}

	emit(): void {
		const v = this.latest;
		if (v === undefined) return;
		this.cancel();
		this.lastAt = this.opts.timers.now();
		this.sentFull = JSON.stringify(v);
		this.sentCore = v === null ? "null" : JSON.stringify(withoutLiveFields(v));
		this.opts.send(v);
	}
}
