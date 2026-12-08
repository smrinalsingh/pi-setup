import assert from "node:assert/strict";
import { test } from "node:test";
import { PendingMessages } from "../../lib/remote-control/pending-messages.ts";

const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });

test("PendingMessages: displays raw text, strips controls, caps the list but not the count, and keeps stable IDs", () => {
	const q = new PendingMessages();
	assert.equal(q.input("idle", undefined), undefined);
	const a = q.input("/skill:first\u009b\x00", "followUp", [image("one")], "skill")!;
	const id = a.pending[0].id;
	assert.match(id, /^q[0-9a-f]{1,32}$/);
	assert.deepEqual(a.pending, [{ id, mode: "followUp", text: "/skill:first", images: 1 }]);
	const b = q.input("next", "steer")!;
	assert.equal(b.pending[1].id, id);
	for (let i = 0; i < 20; i++) q.input(`steer ${i}`, "steer");
	assert.equal(q.state().queued, 22);
	assert.equal(q.state().pending.length, 20);
	assert.equal(q.state().pending[19].text, "steer 18");
	assert.equal(new Set(q.entries().map(e => e.id)).size, 22);
	assert.deepEqual(q.reconcile(false), { queued: 0, pending: [] });
	assert.equal(q.reconcile(false), undefined);
	assert.notEqual(q.input("again", "followUp")!.pending[0].id, id);
});

test("PendingMessages: IDs do not restart when the module is reloaded", async () => {
	const first = new PendingMessages().input("before reload", "steer")!.pending[0];
	const { PendingMessages: Reloaded } = await import(new URL("../../lib/remote-control/pending-messages.ts?reload", import.meta.url).href);
	const next = new Reloaded().input("after reload", "steer")!.pending[0];
	assert.ok(BigInt(`0x${next.id.slice(1)}`) > BigInt(`0x${first.id.slice(1)}`));
});

test("PendingMessages: starting prompt cannot consume a waiter; delivery uses steer then follow-up and skill/template expansion", () => {
	const q = new PendingMessages();
	const follow = q.input("same", "followUp", [image("follow")])!.pending[0];
	q.input("same", "steer", [image("steer")]);
	q.input("/skill:a args", "steer", [], "skill");
	q.input("/template hi", "followUp", [], "prompt");
	assert.equal(q.delivered("same", true, true), undefined);
	assert.equal(q.delivered("same", true)!.pending.find(x => x.text === "same")?.id, follow.id);
	assert.equal(q.delivered('<skill name="a" location="/tmp/a">\nexpanded\n</skill>\n\nargs', true)!.queued, 2);
	assert.equal(q.delivered("same\n\n[image was resized]", true)!.queued, 1);
	assert.equal(q.delivered("expanded template hi", true)!.queued, 0);
	assert.equal(q.delivered("not ours", true), undefined);
	q.input("handled by another extension", "steer");
	assert.deepEqual(q.delivered("real last entry", false), { queued: 0, pending: [] });
});

test("PendingMessages: dequeue clears all candidates when pi reports its queue empty", () => {
	const q = new PendingMessages();
	q.input("steer", "steer", [image("1")]);
	q.input("follow", "followUp");
	assert.equal(q.reconcile(true), undefined, "Alt+Up in a dialog that did not dequeue");
	assert.deepEqual(q.reconcile(false), { queued: 0, pending: [] });
	assert.deepEqual(q.entries(), []);
});

test("PendingMessages: truncates only beyond 2000 Unicode code points, including the ellipsis in the limit", () => {
	for (const length of [1999, 2000, 2001]) {
		const q = new PendingMessages();
		const text = "🙂".repeat(length);
		const displayed = q.input(text, "steer")!.pending[0].text;
		assert.equal(displayed, length <= 2000 ? text : "🙂".repeat(1999) + "…");
		assert.equal([...displayed].length, Math.min(length, 2000));
	}
});
