import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedDialogNote } from "../../lib/remote-control/hosted-dialog.ts";
import { WaitingTracker } from "../../lib/remote-control/waiting.ts";

const waiting = { kind: "confirm", title: "Unpair this device?" };

test("only a hosted RPC session reports a cancelled dialog", () => {
	assert.deepEqual(hostedDialogNote("1", "rpc", waiting), { title: "A dialog was cancelled", text: waiting.title });
	assert.equal(hostedDialogNote("1", "tui", waiting), undefined);
	assert.equal(hostedDialogNote(undefined, "rpc", waiting), undefined);
	assert.equal(hostedDialogNote("0", "rpc", waiting), undefined);
});

test("the ignored /rc settings panel has no cancellation note", async () => {
	const tracker = new WaitingTracker();
	const panel = await tracker.ownPanel(async () => tracker.start("custom", "Settings"));
	assert.equal(hostedDialogNote("1", "rpc", panel ?? null), undefined);
});

test("a cancellation note is limited to 200 title characters", () => {
	const prefix = "x".repeat(199) + "🪴";
	assert.equal(hostedDialogNote("1", "rpc", { ...waiting, title: prefix + "…" })?.text, prefix);
});
