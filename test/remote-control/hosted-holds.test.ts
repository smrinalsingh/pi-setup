import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { HostedHolds, type Holds } from "../../lib/remote-control/hosted-holds.ts";
import { SUBAGENT_LIVENESS, watchSubagentHolds } from "../../lib/remote-control/subagent-holds.ts";

const idle: Holds = { busy: false, dialog: false, shells: 0, subagents: 0, idleCompact: null };

test("HostedHolds sends the initial snapshot and every change, with no duplicate or content", () => {
	const tracker = new HostedHolds(), sent: object[] = [];
	const cases: Holds[] = [idle, { ...idle, busy: true }, { ...idle, dialog: true }, { ...idle, shells: 2 },
		{ ...idle, subagents: 1 }, { ...idle, idleCompact: "armed" }, { ...idle, idleCompact: "running" }, idle];
	for (const holds of cases) {
		tracker.report(holds, f => sent.push(f));
		tracker.report({ ...holds }, f => sent.push(f));
	}
	assert.deepEqual(sent, cases.map(h => ({ t: "holds", ...h })));
});

function eventBus() {
	const bus = new EventEmitter();
	return {
		on(name: string, fn: (event: any) => void) { bus.on(name, fn); return () => { bus.off(name, fn); }; },
		emit(name: string, event: unknown) { bus.emit(name, event); },
	};
}

test("watchSubagentHolds tracks foreground and owned async runs until their results reach the parent", t => {
	const events = eventBus();
	const session = { id: "session", file: "/session.jsonl" };
	let warned = 0, installed = false, changed = 0;
	const holds = watchSubagentHolds({ events, session: () => session, installed: () => installed,
		changed: () => { changed++; }, unavailable: () => { warned++; } });
	t.after(() => holds.stop());
	assert.equal(holds.count(true), 0, "a child without pi-subagents needs no provider");
	installed = true;
	assert.equal(holds.count(), 1, "the provider can still bind while pi starts");
	assert.equal(warned, 0);
	assert.equal(holds.count(true), 1);
	assert.equal(holds.count(true), 1);
	assert.equal(warned, 1, "log once if the installed extension has no provider");

	let active = false, broken = false;
	const registry = (globalThis as any)[SUBAGENT_LIVENESS];
	assert.equal(registry.version, 1);
	const release = registry.register({ name: "pi-subagents", sessionId: session.id, isActive: () => {
		if (broken) throw Error("private details");
		return active;
	} });
	assert.equal(changed, 1);
	assert.equal(holds.count(), 0);
	events.emit("subagent:async-started", { id: "foreign", sessionId: "different" });
	events.emit("task:subagent:lifecycle", { id: "fg", mode: "foreground", status: "started" });
	events.emit("subagent:async-started", { id: "fg", sessionId: session.file });
	events.emit("subagent:async-started", { id: "async", sessionId: session.id });
	assert.equal(holds.count(), 2, "the detached foreground run still counts only once");
	events.emit("task:subagent:lifecycle", { id: "fg", mode: "foreground", status: "completed" });
	events.emit("subagent:process-terminal", { runId: "async" });
	assert.equal(holds.count(), 2, "process exit is not delivery");
	events.emit("subagent:async-complete", { runId: "fg", sessionId: session.file });
	assert.equal(holds.count(), 1);
	active = true;
	events.emit("subagent:async-complete", { id: "async", sessionId: session.id });
	assert.equal(holds.count(), 1, "pi-subagents still holds an accepted wake or restored run");
	active = false;
	assert.equal(holds.count(), 0);
	broken = true;
	assert.equal(holds.count(), 1, "provider failure is not idle");
	assert.equal(warned, 1);
	release();
	assert.equal(holds.count(), 1);
});

test("watchSubagentHolds reconciles a missed completion only with a healthy, inactive provider and after the launch grace", t => {
	const events = eventBus();
	const session = { id: "session", file: null };
	let now = 0, active = false, broken = false;
	const holds = watchSubagentHolds({ events, session: () => session, installed: () => true, now: () => now,
		changed() {}, unavailable() {} });
	t.after(() => holds.stop());
	(globalThis as any)[SUBAGENT_LIVENESS].register({ name: "pi-subagents", sessionId: session.id, isActive: () => {
		if (broken) throw Error("unavailable");
		return active;
	} });
	events.emit("subagent:async-started", { id: "early", sessionId: session.id });
	now = 30_000;
	assert.equal(holds.count(), 1, "the provider may not yet have registered the launch");
	events.emit("subagent:async-started", { id: "recent", sessionId: session.id });
	now++;
	active = true;
	assert.equal(holds.count(), 2, "old starts remain held while the provider is active");
	broken = true;
	assert.equal(holds.count(), 2, "a broken provider cannot clear the observations");
	broken = active = false;
	assert.equal(holds.count(), 1, "the stale start clears despite the missing async-complete");
	now += 30_000;
	assert.equal(holds.count(), 0, "the other start also ages out");
});
