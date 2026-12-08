import assert from "node:assert/strict";
import { test } from "node:test";
import { DialogTracker } from "../../lib/remote-control/dialogs.ts";
import { HOSTED_DIALOG, hostedDialogExpiry, HostedDialogs } from "../../lib/remote-control/hosted-dialog.ts";
import { WaitingTracker } from "../../lib/remote-control/waiting.ts";

function fixture() {
	const dialogs = new DialogTracker(() => {});
	const prompts = new WaitingTracker();
	const messages: object[] = [];
	const notes: string[] = [];
	let waiting = true;
	const bridge = new HostedDialogs(dialogs, message => (messages.push(message), true), () => prompts.ownPanelOpen, () => waiting, title => notes.push(title));
	const open = (fields = {}) => bridge.receive({ t: HOSTED_DIALOG, id: "rpc-1", op: "open", ackBy: Date.now() + 1000,
		dialog: { method: "editor", title: "Edit", prefill: "first draft" }, ...fields });
	return { dialogs, prompts, bridge, messages, notes, open, notWaiting: () => { waiting = false; } };
}

test("a hosted editor is acknowledged and answerable with its own RPC id", () => {
	const { messages, dialogs, open } = fixture();
	open();
	const dialog = dialogs.state!;
	assert.equal(dialog.readOnly, undefined);
	assert.deepEqual(messages, [{ t: HOSTED_DIALOG, op: "ack", id: "rpc-1" }]);
	assert.deepEqual(dialogs.answer({ id: dialog.id, value: "final draft" }), {});
	assert.deepEqual(messages.at(-1), { t: HOSTED_DIALOG, op: "answer", id: "rpc-1", answer: { value: "final draft" } });
	assert.equal(dialogs.state, null);
});

test("hosted expiry and missing waiting spans prevent stale relay requests from being offered", () => {
	const { messages, dialogs, open, notWaiting } = fixture();
	const now = Date.now();
	assert.equal(hostedDialogExpiry(0, now), undefined);
	assert.equal(hostedDialogExpiry(undefined, now), undefined);
	assert.equal(hostedDialogExpiry(123.45, now), now + 123);
	assert.equal(hostedDialogExpiry(3_000_000_000, now), now + 1);
	open({ expiresAt: now - 10 });
	assert.deepEqual(messages.map(m => (m as { op: string }).op), ["ack", "forget"]);
	notWaiting();
	open({ id: "rpc-2" });
	assert.deepEqual(messages.slice(2).map(m => (m as { op: string }).op), ["ack", "forget"]);
	open({ ackBy: now - 10 });
	assert.equal(messages.length, 4);
	assert.equal(dialogs.state, null);
});

test("the end of a hosted waiting span clears every tracked id and tells the daemon to forget", () => {
	const { bridge, messages, dialogs, open } = fixture();
	open();
	open({ id: "rpc-2" });
	const id = dialogs.state!.id;
	assert.equal(dialogs.state!.more, 1);
	bridge.clear();
	assert.equal(dialogs.state, null);
	assert.throws(() => dialogs.answer({ id, value: "late" }), /gone/);
	assert.deepEqual(messages.slice(2), ["rpc-1", "rpc-2"].map(id => ({ t: HOSTED_DIALOG, op: "forget", id })));
});

test("fallback clears the hosted offer and reports one cancellation note; /rc never offers or notes its dialog", async () => {
	const { messages, dialogs, open, bridge, notes, prompts } = fixture();
	open();
	bridge.receive({ t: HOSTED_DIALOG, id: "rpc-1", op: "fallback", title: "Edit" });
	assert.equal(dialogs.state, null);
	assert.deepEqual(notes, ["Edit"]);
	await prompts.ownPanel(async () => {
		open({ id: "own" });
		bridge.receive({ t: HOSTED_DIALOG, id: "own", op: "fallback", title: "Unpair?" });
		assert.equal(dialogs.state, null);
		assert.deepEqual(messages.at(-1), { t: HOSTED_DIALOG, op: "answer", id: "own", answer: { cancelled: true } });
		assert.deepEqual(notes, ["Edit"]);
	});
});
