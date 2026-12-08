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
	const bridge = new HostedDialogs(dialogs, message => (messages.push(message), true), () => prompts.ownPanelOpen, title => notes.push(title));
	const open = (fields = {}) => bridge.receive({ t: HOSTED_DIALOG, id: "rpc-1", op: "open", ackBy: Date.now() + 1000,
		dialog: { method: "editor", title: "Edit", prefill: "first draft" }, ...fields });
	return { dialogs, prompts, bridge, messages, notes, open };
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

test("hosted expiry and ACK deadlines prevent stale relay requests from being offered", () => {
	const { messages, dialogs, open } = fixture();
	const now = Date.now();
	assert.equal(hostedDialogExpiry(0, now), undefined);
	assert.equal(hostedDialogExpiry(undefined, now), undefined);
	assert.equal(hostedDialogExpiry(123.45, now), now + 123);
	assert.equal(hostedDialogExpiry(3_000_000_000, now), now + 1);
	open({ expiresAt: now - 10 });
	open({ id: "rpc-2", ackBy: now - 10 });
	assert.deepEqual(messages, [
		{ t: HOSTED_DIALOG, op: "ack", id: "rpc-1" },
		{ t: HOSTED_DIALOG, op: "answer", id: "rpc-1", answer: { cancelled: true } },
	]);
	assert.equal(dialogs.state, null);
});

test("a daemon close retires only its own hosted dialog", () => {
	const { bridge, dialogs, open } = fixture();
	open();
	open({ id: "rpc-2", dialog: { method: "input", title: "Second" } });
	const id = dialogs.state!.id;
	bridge.receive({ t: HOSTED_DIALOG, op: "close", id: "rpc-1" });
	assert.equal(dialogs.state?.title, "Second");
	assert.throws(() => dialogs.answer({ id, value: "late" }), /gone/);
});

test("hosted shutdown cancels every tracked dialog instead of dropping its native request", () => {
	const { bridge, messages, dialogs, open } = fixture();
	open();
	open({ id: "rpc-2" });
	const id = dialogs.state!.id;
	assert.equal(dialogs.state!.more, 1);
	bridge.cancelAll();
	bridge.cancelAll();
	assert.equal(dialogs.state, null);
	assert.throws(() => dialogs.answer({ id, value: "late" }), /gone/);
	assert.deepEqual(messages.slice(2), ["rpc-1", "rpc-2"].map(id => ({ t: HOSTED_DIALOG, op: "answer", id, answer: { cancelled: true } })));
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
