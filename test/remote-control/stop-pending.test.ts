import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { clearHostedQueue, CLEAR_HOSTED_QUEUE } from "../../lib/remote-control/clear-hosted-queue.ts";
import { appendedEntryItem, branchToSnapshot } from "../../lib/remote-control/items.ts";
import { PendingMessages } from "../../lib/remote-control/pending-messages.ts";
import { restoreTerminalQueue, stopReplayContent, takeHostedQueue, takeTerminalQueue, WAITING_NOT_SENT, WAITING_NOT_SENT_ENTRY } from "../../lib/remote-control/stop-pending.ts";

const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });

function editor(text: string) {
	return { getEditorText: () => text, setEditorText: (next: string) => { text = next; } };
}

test("stopReplayContent joins literal texts and attaches images without sending any omission notice to the model", () => {
	const images = [image("first"), image("second")];
	assert.deepEqual(stopReplayContent({ texts: ["/literal\n\nparagraph", "follow up", "last"], images, imagesOmitted: 3 }), [
		{ type: "text", text: "/literal\n\nparagraph\n\nfollow up\n\nlast" }, ...images,
	]);
	assert.deepEqual(stopReplayContent({ texts: [""], images, imagesOmitted: 0 }), [{ type: "text", text: "" }, ...images]);
	assert.equal(stopReplayContent({ texts: [" ", "\n"], images: [], imagesOmitted: 1 }), undefined);
});

test("takeTerminalQueue leaves pi’s restored editor alone unless the draft suffix matches exactly", () => {
	const q = new PendingMessages();
	q.input("one\n\nparagraph", "steer", [image("steer")]);
	q.input("two", "followUp");
	const draft = "  draft  ";
	const restored = `one\n\nparagraph\n\ntwo\n\n${draft}`;
	const ui = editor(restored);
	assert.equal(takeTerminalQueue(ui, draft.trim(), q.entries()), undefined);
	assert.equal(ui.getEditorText(), restored, "suffix mismatch leaves native restoration alone");
	const queue = takeTerminalQueue(ui, draft, q.entries())!;
	assert.deepEqual(queue, { texts: ["one\n\nparagraph\n\ntwo"], images: [image("steer")], imagesOmitted: 0 });
	assert.equal(ui.getEditorText(), draft);
	restoreTerminalQueue(ui, queue.texts);
	assert.equal(ui.getEditorText(), restored, "a replay failure restores the text");
});

test("takeTerminalQueue replays two multiline template expansions as one prefix and restores the draft", () => {
	const q = new PendingMessages();
	q.input("/second", "followUp", [image("follow")], "prompt");
	q.input("/first", "steer", [image("steer")], "prompt");
	const expanded = "first\n\nparagraph\n\nsecond\n\nparagraph";
	const draft = "draft\n\nwith paragraphs";
	const ui = editor(`${expanded}\n\n${draft}`);
	assert.deepEqual(takeTerminalQueue(ui, draft, q.entries()), {
		texts: [expanded], images: [image("steer"), image("follow")], imagesOmitted: 0,
	});
	assert.equal(ui.getEditorText(), draft);
});

test("takeTerminalQueue keeps pi’s literal text but omits images if the tracked join differs", () => {
	const q = new PendingMessages();
	q.input("same", "steer", [image("handled")]);
	q.input("same", "steer", [image("admitted")]);
	const ui = editor("same");
	assert.deepEqual(takeTerminalQueue(ui, " \t", q.entries()), { texts: ["same"], images: [], imagesOmitted: 2 });
	assert.equal(ui.getEditorText(), " \t");
});

test("takeTerminalQueue handles pi restoring only the draft for an image-only waiter", () => {
	const q = new PendingMessages();
	q.input("", "steer", [image("retained")]);
	const ui = editor("draft");
	assert.deepEqual(takeTerminalQueue(ui, "draft", q.entries()), { texts: [""], images: [image("retained")], imagesOmitted: 0 });
	assert.equal(ui.getEditorText(), "draft");
});

test("takeHostedQueue uses RPC clear_queue text and per-mode FIFO images, even with duplicates and templates", async () => {
	const q = new PendingMessages();
	q.input("/follow", "followUp", [image("third")], "prompt");
	q.input("same", "steer", [image("first")]);
	q.input("same", "steer", [image("second")]);
	const reply = { steering: ["same", "same"], followUp: ["expanded follow-up"] };
	const channel = Object.assign(new EventEmitter(), {
		connected: true,
		send(message: { t: string; id: string }) {
			assert.equal(message.t, CLEAR_HOSTED_QUEUE);
			this.emit("message", { t: CLEAR_HOSTED_QUEUE, id: "wrong id", queue: {} });
			this.emit("message", { ...message, queue: reply });
		},
	});
	assert.deepEqual(await takeHostedQueue(() => clearHostedQueue(channel), q.entries(), () => assert.fail("should recover")), {
		texts: [...reply.steering, ...reply.followUp], images: [image("first"), image("second"), image("third")], imagesOmitted: 0,
	});
	assert.equal(channel.listenerCount("message"), 0);
});

test("takeHostedQueue omits all tracked images for an unaligned mode, even if the text matches", async () => {
	const q = new PendingMessages();
	q.input("same", "steer", [image("handled")]);
	q.input("same", "steer", [image("admitted")]);
	q.input("follow", "followUp", [image("aligned")]);
	const reply = { steering: ["same"], followUp: ["follow"] };
	assert.deepEqual(await takeHostedQueue(async () => reply, q.entries(), () => assert.fail("should recover")), {
		texts: ["same", "follow"], images: [image("aligned")], imagesOmitted: 2,
	});
	assert.deepEqual(await takeHostedQueue(async () => ({ ...reply, followUp: ["follow", "untracked"] }), q.entries(), () => assert.fail("should recover")), {
		texts: ["same", "follow", "untracked"], images: [], imagesOmitted: 3,
	}, "equal total counts do not compensate for a discrepancy in a mode");
});

test("takeHostedQueue drops out-of-budget images without replaying an image-only waiter as text", async () => {
	const q = new PendingMessages();
	q.input("", "steer", Array(5).fill(image("over cache budget")));
	assert.equal(q.state().pending[0].images, 5);
	const queue = (await takeHostedQueue(async () => ({ steering: [""], followUp: [] }), q.entries(), () => assert.fail("should recover")))!;
	assert.deepEqual(queue, { texts: [""], images: [], imagesOmitted: 5 });
	assert.equal(stopReplayContent(queue), undefined);
});

test("hosted Stop keeps a failure as an info note on the live transcript and after reattach", async () => {
	const q = new PendingMessages();
	q.input("not sent", "steer");
	const channel = Object.assign(new EventEmitter(), { connected: false, send: () => assert.fail("disconnected") });
	const texts: string[][] = [];
	assert.equal(await takeHostedQueue(() => clearHostedQueue(channel), q.entries(), value => texts.push(value)), undefined);
	assert.deepEqual(texts, [["not sent"]]);
	const entry = { type: "custom", customType: WAITING_NOT_SENT_ENTRY, id: "note", timestamp: new Date(0).toISOString(), data: { text: texts[0].join("\n\n") } };
	const note = { id: "note", k: "note", ts: 0, sub: "info", title: WAITING_NOT_SENT, text: "not sent" };
	assert.deepEqual(appendedEntryItem(entry), note);
	assert.deepEqual(branchToSnapshot([entry]), { items: [note], truncated: 0 });
});
