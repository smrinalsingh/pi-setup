import assert from "node:assert/strict";
import { test } from "node:test";
import { WaitingTracker } from "../../lib/remote-control/waiting.ts";

/**
 * Mimics pi's ExtensionRunner.withUIPrompt: only the outermost dialog emits, and both events are delivered
 * from a microtask (so they reach the extension after the dialog call, and the end before the await resumes).
 */
function fakeUi(tracker: WaitingTracker, reported: unknown[]) {
	let depth = 0;
	const emit = (fn: () => void) => queueMicrotask(fn);
	return async function dialog<T>(kind: string, title: string | undefined, run: () => Promise<T>): Promise<T> {
		if (depth++ === 0)
			emit(() => {
				const w = tracker.start(kind, title);
				if (w) reported.push({ status: "waiting", waiting: w });
			});
		try {
			return await run();
		} finally {
			if (--depth === 0)
				emit(() => {
					if (tracker.end()) reported.push({ waiting: null });
				});
		}
	};
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("terminal dialogs are reported as waiting {kind,title}, then cleared", async () => {
	const tracker = new WaitingTracker();
	const reported: unknown[] = [];
	const dialog = fakeUi(tracker, reported);
	await dialog("confirm", "Unpair this device?", async () => {
		await tick();
		assert.deepEqual(reported, [{ status: "waiting", waiting: { kind: "confirm", title: "Unpair this device?" } }]);
		return true;
	});
	await tick();
	assert.deepEqual(reported.at(-1), { waiting: null });
	assert.equal(reported.length, 2);
	await dialog("custom", undefined, async () => tick());
	await tick();
	assert.deepEqual(
		reported.slice(2),
		[{ status: "waiting", waiting: { kind: "custom", title: "" } }, { waiting: null }],
		"other extensions' custom UI is reported",
	);
});

test("the /rc settings panel (our own custom dialog) is never reported (§8.5)", async () => {
	const tracker = new WaitingTracker();
	const reported: unknown[] = [];
	const dialog = fakeUi(tracker, reported);
	await tracker.ownPanel(() => dialog("custom", undefined, async () => tick()));
	await tick();
	assert.deepEqual(reported, []);
	assert.equal(tracker.ownPanelOpen, false);
	assert.equal(tracker.ignoring, false);
	// A dialog after the panel is reported normally.
	await dialog("input", "Pairing code", async () => tick());
	await tick();
	assert.deepEqual(reported, [{ status: "waiting", waiting: { kind: "input", title: "Pairing code" } }, { waiting: null }]);
});

test("a panel that throws still re-enables reporting", async () => {
	const tracker = new WaitingTracker();
	const reported: unknown[] = [];
	const dialog = fakeUi(tracker, reported);
	await assert.rejects(
		tracker.ownPanel(() =>
			dialog("custom", undefined, async () => {
				throw new Error("boom");
			}),
		),
		/boom/,
	);
	await tick();
	assert.deepEqual(reported, []);
	await dialog("select", "Pick", async () => tick());
	await tick();
	assert.equal(reported.length, 2);
});
