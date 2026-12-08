// TEST ONLY: shared helpers for the subagent tests: fake timers and the recorded `status.json` fixtures
// (fixtures/subagents/*.json: real pi-subagents 0.90.0 run files, prompts and output removed, paths rewritten).
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function fakeTimers(start = 1_000_000) {
	let now = start;
	let tasks: { at: number; fn: () => void; id: number }[] = [];
	let n = 0;
	return {
		timers: {
			now: () => now,
			setTimeout: (fn: () => void, ms: number) => {
				const id = ++n;
				tasks.push({ at: now + ms, fn, id });
				return id;
			},
			clearTimeout: (id: unknown) => {
				tasks = tasks.filter((t) => t.id !== id);
			},
		},
		advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const next = tasks.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
				if (!next) break;
				now = next.at;
				tasks = tasks.filter((t) => t !== next);
				next.fn();
			}
			now = end;
		},
		pending: () => tasks.length,
	};
}

/** A recorded status.json, fresh copy each call. */
export const fixture = (name: string): any => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "subagents", `${name}.json`), "utf8"));

/** Lets pending promise callbacks run. */
export const flush = async () => {
	for (let i = 0; i < 10; i++) await Promise.resolve();
};
