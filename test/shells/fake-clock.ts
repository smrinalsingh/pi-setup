import type { Clock } from "../../lib/shells/wakes.ts";
export class FakeClock implements Clock {
	time = 0;
	timers = new Map<() => void, number>();
	now() {
		return this.time;
	}
	later(fn: () => void, ms: number) {
		this.timers.set(fn, this.time + ms);
		return fn;
	}
	cancel(fn: () => void) {
		this.timers.delete(fn);
	}
	tick(ms: number) {
		const end = this.time + ms;
		while (true) {
			const first = [...this.timers].sort((a, b) => a[1] - b[1])[0];
			if (!first || first[1] > end) break;
			this.time = first[1];
			this.timers.delete(first[0]);
			first[0]();
		}
		this.time = end;
	}
}
