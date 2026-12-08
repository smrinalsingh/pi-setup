import assert from "node:assert/strict";
import { test } from "node:test";
import { SubsGate } from "../../lib/remote-control/subagent-gate.ts";
import type { SubagentsValue } from "../../lib/remote-control/subagent-runs.ts";
import { fakeTimers } from "./subagent-helpers.ts";

const value = (state: string, turns: number, label = "x"): SubagentsValue =>
	({
		runs: [
			{
				id: "r1",
				mode: "single",
				fg: false,
				state,
				label,
				parent: null,
				key: null,
				cwd: null,
				startedAt: 1,
				endedAt: null,
				deadlineAt: null,
				error: null,
				can: [],
				steps: [{ i: 0, agent: "a", label: null, status: "running", model: null, thinking: null, attention: null, tool: null, progress: null, turns, tools: turns, tokens: null, lastActivityAt: turns, can: [], transcript: false, nested: 0 }],
			},
		],
		requests: [],
	}) as SubagentsValue;

function setup(viewers = 1) {
	const ft = fakeTimers();
	const sent: Array<{ at: number; v: SubagentsValue | null }> = [];
	const audience = { n: viewers };
	const gate = new SubsGate({ send: (v) => sent.push({ at: ft.timers.now(), v }), viewers: () => audience.n, timers: ft.timers });
	return { ft, sent, gate, audience };
}

test("the first value is sent at once; an unchanged value is never sent again", () => {
	const { gate, sent, ft } = setup();
	gate.offer(value("running", 1));
	assert.equal(sent.length, 1);
	ft.advance(5000);
	gate.offer(value("running", 1));
	assert.equal(sent.length, 1);
});

test("at most one subs per second; the newest value goes out when the second is up", () => {
	const { gate, sent, ft } = setup();
	gate.offer(value("running", 1));
	ft.advance(100);
	gate.offer(value("running", 2));
	gate.offer(value("running", 3));
	assert.equal(sent.length, 1);
	ft.advance(899);
	assert.equal(sent.length, 1);
	ft.advance(1);
	assert.equal(sent.length, 2);
	assert.equal(sent[1].v!.runs[0].steps[0].turns, 3);
	assert.equal(sent[1].at - sent[0].at, 1000);
	ft.advance(5000);
	assert.equal(sent.length, 2, "no trailing resend of the same value");
});

test("with no viewers only state, attention, label and request changes are sent; live fields wait for a viewer", () => {
	const { gate, sent, ft, audience } = setup(0);
	gate.offer(value("running", 1));
	ft.advance(2000);
	gate.offer(value("running", 2));
	ft.advance(2000);
	assert.equal(sent.length, 1, "a live-field change is held back");
	gate.offer(value("running", 3, "renamed"));
	assert.equal(sent.length, 2, "a label change is sent");
	ft.advance(2000);
	gate.offer(value("paused", 3, "renamed"));
	assert.equal(sent.length, 3, "a state change is sent");
	ft.advance(2000);
	gate.offer(value("paused", 9, "renamed"));
	assert.equal(sent.length, 3);
	audience.n = 1;
	gate.offer(gate.latest!);
	assert.equal(sent.length, 4, "a viewer gets the held-back live fields");
	assert.equal(sent[3].v!.runs[0].steps[0].turns, 9);
});

test("reset (a new connection) sends the next value at once even when it equals the last one", () => {
	const { gate, sent } = setup();
	gate.offer(value("running", 1));
	gate.reset();
	gate.offer(value("running", 1));
	assert.equal(sent.length, 2);
	gate.reset();
	gate.offer(null);
	gate.offer(null);
	assert.deepEqual(sent.slice(2).map((s) => s.v), [null]);
});

test("cancel leaves no timer", () => {
	const { gate, ft } = setup();
	gate.offer(value("running", 1));
	gate.offer(value("running", 2));
	assert.equal(ft.pending(), 1);
	gate.cancel();
	assert.equal(ft.pending(), 0);
});
