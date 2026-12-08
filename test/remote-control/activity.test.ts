import assert from "node:assert/strict";
import { test } from "node:test";
import { Activity, deriveStatus } from "../../lib/remote-control/activity.ts";

test("deriveStatus: waiting > compacting > working > idle", () => {
	const f = (waiting: boolean, compacting: boolean, running: boolean) => deriveStatus({ waiting, compacting, running });
	assert.equal(f(false, false, false), "idle");
	assert.equal(f(false, false, true), "working");
	assert.equal(f(false, true, false), "compacting");
	assert.equal(f(false, true, true), "compacting");
	assert.equal(f(true, true, true), "waiting");
	assert.equal(f(true, false, false), "waiting");
});

test("a dialog restores working or idle, whichever is current when it closes", () => {
	const a = new Activity();
	assert.deepEqual(a.agentStart(), { status: "working" });
	assert.deepEqual(a.promptStart({ kind: "confirm", title: "Allow?" }), { status: "waiting", waiting: { kind: "confirm", title: "Allow?" } });
	assert.deepEqual(a.promptEnd(), { status: "working", waiting: null });
	a.promptStart({ kind: "select", title: "Pick" });
	assert.deepEqual(a.agentSettled(false), { status: "waiting", queued: 0 }, "settling under a dialog stays waiting");
	assert.deepEqual(a.promptEnd(), { status: "idle", waiting: null });
});

test("compaction: compacting from start until it ends or fails, then back to the right status", () => {
	const a = new Activity();
	assert.deepEqual(a.compactionStart(), { status: "compacting" });
	assert.deepEqual(a.compactionEnd(), { status: "idle" });
	// Automatic compaction in a running agent (threshold / overflow) restores working.
	a.agentStart();
	assert.deepEqual(a.compactionStart(), { status: "compacting" });
	assert.deepEqual(a.compactionFailed("Compaction failed: boom"), { state: { status: "working" }, note: "boom" });
	// A dialog during compaction wins, and closing it returns to compacting.
	a.compactionStart();
	a.promptStart({ kind: "confirm", title: "x" });
	assert.equal(a.status(), "waiting");
	assert.deepEqual(a.promptEnd(), { status: "compacting", waiting: null });
	assert.deepEqual(a.compactionEnd(), { status: "working" });
});

test("compactionFailed: a note only for failures after compaction started that carry an error", () => {
	const a = new Activity();
	assert.equal(a.compactionFailed("Compaction failed: Nothing to compact (session too small)").note, undefined, "never started");
	a.compactionStart();
	assert.equal(a.compactionFailed(undefined).note, undefined, "cancelled");
	a.compactionStart();
	assert.equal(a.compactionFailed("provider down").note, "provider down");
	a.compactionStart();
	assert.equal(a.compactionFailed("Compaction failed: ").note, "Compaction failed: ");
});

test("idle compaction is quiet and only the matching attempt can clear it", async () => {
	const a = new Activity();
	a.quietCompactionStart("old");
	a.quietCompactionStart("current");
	a.quietCompactionEnd("old");
	assert.equal(a.compacting, true, "do not overlap the native commit with another panel compaction");
	assert.equal(a.status(), "idle", "even a reconnecting snapshot is quiet");
	await assert.rejects(a.requestCompaction(() => assert.fail("must not start")), /compaction already in progress/);
	assert.deepEqual(a.compactionFailed("Already compacted"), { state: { status: "idle" }, note: undefined }, "do not suppress the normal early failure path");
	assert.equal(a.compacting, true, "an untagged failure does not clear the quiet attempt");
	assert.deepEqual(a.compactionStart(), { status: "compacting" }, "the manual path still publishes busy");
	a.quietCompactionEnd("current");
	assert.equal(a.status(), "compacting", "the quiet callback does not clear a normal attempt");
	assert.deepEqual(a.compactionFailed("provider down"), { state: { status: "idle" }, note: "provider down" });
	assert.equal(a.compacting, false);
});

test("requestCompaction settles when compaction starts; one at a time; errors before the start reject", async () => {
	const a = new Activity();
	let settle!: (err?: Error) => void;
	let resolved = false;
	const p = a.requestCompaction((s) => (settle = s)).then((v) => ((resolved = true), v));
	await Promise.resolve();
	assert.equal(resolved, false, "not before session_before_compact");
	await assert.rejects(a.requestCompaction(() => assert.fail("must not start")), /compaction already in progress/);
	a.compactionStart();
	assert.deepEqual(await p, {});
	// Still running: a second request is refused even though the first one has settled.
	await assert.rejects(a.requestCompaction(() => assert.fail("must not start")), /compaction already in progress/);
	settle(); // pi's onComplete arrives later and changes nothing
	a.compactionEnd();

	const failing = a.requestCompaction((s) => s(new Error("Already compacted")));
	await assert.rejects(failing, /Already compacted/);
	assert.equal(a.compactRequest, undefined);

	const throwing = a.requestCompaction(() => {
		throw new Error("no model");
	});
	await assert.rejects(throwing, /no model/);

	// onComplete without a session_before_compact (not expected, but it must not hang).
	assert.deepEqual(await a.requestCompaction((s) => s()), {});
});

test("queued: counted on input while streaming, one less per delivered message, reset when pi's queue is empty", () => {
	const a = new Activity();
	assert.equal(a.input(undefined), undefined, "idle input is not queued");
	assert.deepEqual(a.input("steer"), { queued: 1 });
	assert.deepEqual(a.input("followUp"), { queued: 2 });
	assert.deepEqual(a.userMessageStart(true), { queued: 1 });
	assert.deepEqual(a.userMessageStart(false), { queued: 0 });
	assert.equal(a.userMessageStart(false), undefined, "no change, nothing to send");
	assert.equal(a.turnEnd(false), undefined);
});

test("queued: an input another extension handled (counted, never delivered) is corrected once pi's queue is empty", () => {
	const a = new Activity();
	a.agentStart();
	a.input("steer"); // handled by another extension: never queued, never delivered
	a.input("steer"); // really queued
	assert.equal(a.queued, 2);
	assert.deepEqual(a.userMessageStart(false), { queued: 0 }, "the real one was delivered and nothing is pending");
	a.input("followUp");
	assert.equal(a.turnEnd(true), undefined, "still pending: keep the count");
	assert.deepEqual(a.turnEnd(false), { queued: 0 });
	a.input("followUp");
	assert.deepEqual(a.agentSettled(false), { status: "idle", queued: 0 });
	a.input("followUp");
	assert.deepEqual(a.agentSettled(true), { status: "idle", queued: 1 });
});
