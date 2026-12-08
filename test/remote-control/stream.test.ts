import assert from "node:assert/strict";
import { test } from "node:test";
import { clipDelta, StreamBuffer, ToolOutThrottle } from "../../lib/remote-control/stream.ts";

test("clipDelta keeps a block within the limit", () => {
	assert.equal(clipDelta(0, "abc", 10), "abc");
	assert.equal(clipDelta(8, "abc", 10), "ab");
	assert.equal(clipDelta(10, "abc", 10), "");
	assert.equal(clipDelta(12, "abc", 10), "");
	assert.equal(clipDelta(-5, "abc", 10), "abc");
});

test("StreamBuffer coalesces consecutive deltas of the same block", () => {
	const b = new StreamBuffer();
	assert.equal(b.take(), undefined);
	b.push(0, "think", "pl");
	b.push(0, "think", "an");
	b.push(1, "text", "Running ");
	b.push(1, "text", "ls.");
	b.push(1, "text", "");
	b.push(0, "think", "!");
	assert.equal(b.pending, true);
	assert.deepEqual(b.take(), {
		kind: "delta",
		parts: [
			{ i: 0, t: "think", d: "plan" },
			{ i: 1, t: "text", d: "Running ls." },
			{ i: 0, t: "think", d: "!" },
		],
	});
	assert.equal(b.pending, false);
	assert.equal(b.take(), undefined);
});

test("StreamBuffer: any other sub-event turns the next flush into a set and drops buffered deltas", () => {
	const b = new StreamBuffer();
	b.push(0, "text", "a");
	b.markDirty();
	b.push(0, "text", "b");
	assert.deepEqual(b.take(), { kind: "set" });
	assert.equal(b.pending, false);
	b.push(0, "text", "c");
	assert.deepEqual(b.take(), { kind: "delta", parts: [{ i: 0, t: "text", d: "c" }] });
	b.markDirty();
	b.clear();
	assert.equal(b.take(), undefined);
});

function fakeTimers() {
	let now = 0;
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
			now += ms;
			for (const t of tasks.filter((t) => t.at <= now)) {
				tasks = tasks.filter((x) => x !== t);
				t.fn();
			}
		},
		pending: () => tasks.length,
	};
}

test("ToolOutThrottle sends at most once per interval per tool, with a trailing send of the newest output", () => {
	const ft = fakeTimers();
	const sent: [string, string][] = [];
	const t = new ToolOutThrottle(250, (id, out) => sent.push([id, out]), () => true, ft.timers);
	t.offer("a", "1");
	t.offer("b", "x");
	t.offer("a", "12");
	t.offer("a", "123");
	assert.deepEqual(sent, [["a", "1"], ["b", "x"]]);
	ft.advance(249);
	assert.equal(sent.length, 2);
	ft.advance(1);
	assert.deepEqual(sent.at(-1), ["a", "123"]);
	ft.advance(1000);
	assert.equal(sent.length, 3);
	t.offer("a", "1234");
	assert.deepEqual(sent.at(-1), ["a", "1234"]);
});

test("ToolOutThrottle: finish drops pending output; inactive only remembers until flushAll", () => {
	const ft = fakeTimers();
	const sent: [string, string][] = [];
	let active = true;
	const t = new ToolOutThrottle(250, (id, out) => sent.push([id, out]), () => active, ft.timers);
	t.offer("a", "1");
	t.offer("a", "12");
	t.finish("a");
	ft.advance(500);
	assert.deepEqual(sent, [["a", "1"]]);
	assert.equal(ft.pending(), 0);

	active = false;
	t.offer("b", "x");
	t.offer("b", "xy");
	ft.advance(500);
	assert.equal(sent.length, 1);
	active = true;
	t.flushAll();
	assert.deepEqual(sent.at(-1), ["b", "xy"]);
	t.flushAll();
	assert.equal(sent.length, 2);
	t.offer("c", "q");
	t.clear();
	assert.equal(ft.pending(), 0);
});
