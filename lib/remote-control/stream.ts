// Streaming helpers: delta coalescing for assistant messages and per-tool output throttling (DESIGN.md §8.5).
// No pi imports.

export type DeltaPart = { i: number; t: "text" | "think"; d: string };
export type StreamFlush = { kind: "set" } | { kind: "delta"; parts: DeltaPart[] } | undefined;

/**
 * Buffers text/thinking deltas between flushes. Any other stream sub-event marks the buffer dirty: the next
 * flush is then a `set` of the whole partial message and the buffered deltas are discarded (the set holds them).
 */
export class StreamBuffer {
	parts: DeltaPart[] = [];
	dirty = false;

	push(i: number, t: "text" | "think", d: string): void {
		if (!d) return;
		const last = this.parts[this.parts.length - 1];
		if (last && last.i === i && last.t === t) last.d += d;
		else this.parts.push({ i, t, d });
	}

	markDirty(): void {
		this.dirty = true;
	}

	get pending(): boolean {
		return this.dirty || this.parts.length > 0;
	}

	take(): StreamFlush {
		if (this.dirty) {
			this.clear();
			return { kind: "set" };
		}
		if (!this.parts.length) return undefined;
		const parts = this.parts;
		this.parts = [];
		return { kind: "delta", parts };
	}

	clear(): void {
		this.parts = [];
		this.dirty = false;
	}
}

/**
 * Part of a streamed delta that keeps its block within `max` characters, given the block's length before the
 * delta. Empty once the block is at the limit: the final `set` carries the cut text and its marker.
 */
export function clipDelta(lengthBefore: number, delta: string, max: number): string {
	const room = max - Math.max(0, lengthBefore);
	if (room <= 0) return "";
	return delta.length <= room ? delta : delta.slice(0, room);
}

export type Timers = {
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => unknown;
	clearTimeout: (handle: unknown) => void;
};

export const realTimers: Timers = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

type ToolSlot = { last: number; latest?: string; timer?: unknown };

/**
 * At most one `out` update per tool per interval, with a trailing send so the newest partial is not lost.
 * While `active()` is false (no viewers) updates are only remembered; `flushAll()` sends them later.
 */
export class ToolOutThrottle {
	interval: number;
	send: (id: string, out: string) => void;
	active: () => boolean;
	timers: Timers;
	slots = new Map<string, ToolSlot>();

	constructor(interval: number, send: (id: string, out: string) => void, active: () => boolean, timers: Timers = realTimers) {
		this.interval = interval;
		this.send = send;
		this.active = active;
		this.timers = timers;
	}

	offer(id: string, out: string): void {
		let s = this.slots.get(id);
		if (!s) this.slots.set(id, (s = { last: -Infinity }));
		s.latest = out;
		if (!this.active()) return;
		const wait = s.last + this.interval - this.timers.now();
		if (wait <= 0) return this.emit(id, s);
		if (s.timer === undefined) {
			s.timer = this.timers.setTimeout(() => {
				s.timer = undefined;
				if (this.slots.get(id) === s && this.active()) this.emit(id, s);
			}, wait);
		}
	}

	flushAll(): void {
		for (const [id, s] of this.slots) this.emit(id, s);
	}

	/** Tool finished: its final result is sent separately, so pending partial output is dropped. */
	finish(id: string): void {
		const s = this.slots.get(id);
		if (s?.timer !== undefined) this.timers.clearTimeout(s.timer);
		this.slots.delete(id);
	}

	clear(): void {
		for (const id of [...this.slots.keys()]) this.finish(id);
	}

	emit(id: string, s: ToolSlot): void {
		if (s.latest === undefined) return;
		const out = s.latest;
		s.latest = undefined;
		s.last = this.timers.now();
		this.send(id, out);
	}
}
