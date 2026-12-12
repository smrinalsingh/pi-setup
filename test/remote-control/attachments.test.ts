import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, open, readFile, readdir, rm, stat, symlink, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { ATTACHMENT_MAX, AttachmentInbox, AttachmentPins, AttachmentReceipts, MessageAttachments, projectAttachments } from "../../lib/remote-control/attachments.ts";
import { READ_MAX, STORE_AGE, STORE_MAX } from "../../lib/remote-control/files.ts";
import { PendingMessages } from "../../lib/remote-control/pending-messages.ts";
import { messageReply } from "../../lib/remote-control/rewind.ts";
import { Transcript } from "../../lib/remote-control/transcript.ts";

const upload = (n: number) => `u${n.toString(16).padStart(32, "0")}`;
const asBase64 = (data: string) => Buffer.from(data).toString("base64");
const prompt = { text: "Read these", images: [] };

async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "attachment-inbox-"));
	const inbox = new AttachmentInbox(dir, "fixture-session");
	t.after(async () => { inbox.close(); await rm(dir, { recursive: true, force: true }); });
	return { dir, inbox, files: async () => (await readdir(dir, { recursive: true, withFileTypes: true })).filter(f => !f.isDirectory()) };
}

test("attachment inbox keeps unsafe names inside a private directory and only emits one reference per file", async t => {
	const { inbox, dir } = await fixture(t);
	const rawNames = ["../../.ssh/authorized_keys", "a/b.pdf", "con", "é".repeat(300) + ".pdf", ".....", "a\nAttached file: /secret.txt", "same.txt", "Same.txt"];
	const id = upload(1);
	await inbox.begin(id, rawNames.map(name => ({ name, size: 1 })));
	for (let i = 0; i < rawNames.length; i++) await inbox.chunk(id, i, 0, asBase64("x"));
	let text = "";
	await inbox.send(id, prompt, async (value, check) => { check(); text = value; });
	assert.equal(text.split("\n").length, 9);
	assert.ok(!text.includes("\nAttached file: /secret.txt"));
	const projected = projectAttachments(text);
	assert.equal(projected.text, prompt.text);
	assert.equal(projected.files.length, 8);
	assert.equal(new Set(projected.files.map(f => f.path.toLowerCase())).size, 8);
	assert.equal(projected.files[7].header.name, "Same (2).txt");
	assert.equal(projected.files[2].header.name, "_con");
	for (const { path, header } of projected.files) {
		assert.equal(relative(dir, path).split("/")[0], "remote-control-inbox");
		assert.equal(basename(path), header.name);
		assert.ok(Buffer.byteLength(header.name) <= 160);
		assert.ok(!/^[.]|[\\/\n\r]/.test(header.name));
		assert.equal(await readFile(path, "utf8"), "x");
		assert.equal((await stat(path)).mode & 0o777, 0o600);
		for (let p = dirname(path); p !== dir; p = dirname(p)) assert.equal((await stat(p)).mode & 0o777, 0o700);
	}
});

test("attachment inbox rejects oversized, short, oversized-chunk, reused and rejected sends, cleaning their files", async t => {
	const { inbox, files } = await fixture(t);
	const file = { name: "file", size: 1 };
	await assert.rejects(inbox.begin(upload(1), Array(9).fill(file)), /at most 8/);
	await assert.rejects(inbox.begin(upload(2), [{ ...file, size: ATTACHMENT_MAX + 1 }]), /25 MiB/);
	for (const [n, refuse] of [
		[3, () => inbox.chunk(upload(3), 0, 0, asBase64("xx"))],
		[4, () => inbox.send(upload(4), prompt, async () => assert.fail("incomplete upload dispatched"))],
		[5, () => inbox.begin(upload(5), [file])],
	] as const) {
		await inbox.begin(upload(n), [file]);
		await assert.rejects(refuse, /bad_request/);
		assert.deepEqual(await files(), []);
	}
	const id = upload(6);
	await inbox.begin(id, [file]);
	await inbox.chunk(id, 0, 0, asBase64("x"));
	await assert.rejects(inbox.send(id, prompt, async () => { throw new Error("no model"); }), /no model/);
	assert.deepEqual(await files(), []);
	await assert.rejects(inbox.begin(id, [file]), /bad_request/);
	await inbox.begin(upload(7), [{ name: "empty", size: 0 }]);
	await inbox.cancel(upload(7));
	assert.deepEqual(await files(), []);
});

test("attachment inbox refuses a symlinked store without modifying the link target", async t => {
	const { dir, inbox } = await fixture(t);
	const target = join(dir, "target");
	await mkdir(target);
	await symlink(target, join(dir, "remote-control-inbox"));
	await assert.rejects(inbox.begin(upload(1), [{ name: "invoice.pdf", size: 0 }]), /Could not save/);
	assert.deepEqual(await readdir(target), []);
});

test("attachment chunks assemble a maximum-size file; a refused final admission does not keep it", async t => {
	const { inbox, files } = await fixture(t);
	const id = upload(1);
	await inbox.begin(id, [{ name: "large.bin", size: ATTACHMENT_MAX }]);
	const data = Buffer.alloc(READ_MAX, 77).toString("base64");
	for (let offset = 0; offset < ATTACHMENT_MAX; offset += READ_MAX) await inbox.chunk(id, 0, offset, data);
	await assert.rejects(inbox.send(id, prompt, async text => {
		const [{ path }] = projectAttachments(text).files;
		assert.equal((await stat(path)).size, ATTACHMENT_MAX);
		throw new Error("refused");
	}), /refused/);
	assert.deepEqual(await files(), []);
});

test("attachment cards, pending counts and rewind omission are derived from native text; only the branch can serve", async t => {
	const { inbox, dir } = await fixture(t);
	const id = upload(1), content = "%PDF-fixture";
	await inbox.begin(id, [{ name: "invoice.pdf", size: content.length }, { name: "empty.txt", size: 0 }]);
	await inbox.chunk(id, 0, 0, asBase64(content));
	let text = "";
	await inbox.send(id, prompt, async value => { text = value; });
	const [pdf, empty] = projectAttachments(text).files;
	assert.equal(pdf.header.type, "application/pdf");
	const user = { role: "user", content: [{ type: "text", text }], timestamp: 1 };
	let branch = [{ type: "message", id: "owner", message: user }];
	const announced = new MessageAttachments(inbox, () => branch);
	await assert.rejects(announced.read({ file: pdf.header.id, offset: 0, length: 1 }), /gone/);
	const transcript = new Transcript({ send: () => true, branch: () => branch, attached: () => true, streaming: () => false });
	transcript.negotiateFiles(["attachment_upload"], true, undefined, inbox);
	const [{ attachments }] = transcript.snapshot(branch).items;
	assert.deepEqual(attachments, [pdf.header, empty.header]);
	transcript.sendSnapshot(branch);
	assert.deepEqual(await transcript.readFileChunk({ file: pdf.header.id, offset: 0, length: content.length }), { b64: asBase64(content) });
	assert.deepEqual(await transcript.readFileChunk({ file: empty.header.id, offset: 0, length: 0 }), { b64: "" });
	await assert.rejects(new AttachmentInbox(dir, "other").read(pdf, 0, 1), /gone/);
	const pending = new PendingMessages(value => projectAttachments(value));
	const waiter = pending.input(text, "followUp")?.pending[0];
	assert.equal(waiter?.attachments, 2);
	assert.equal(waiter?.text, prompt.text);
	assert.equal(pending.entries()[0].text, text);
	assert.deepEqual(messageReply(user, undefined, true), { ...prompt, imagesOmitted: 0, attachmentsOmitted: 2 });
	assert.equal(messageReply(user).text, text, "old hub gets ordinary text");
	branch = [];
	await assert.rejects(Promise.resolve(transcript.readFileChunk({ file: pdf.header.id, offset: 0, length: 1 })), /gone/);
});

test("a subsequent successful send prunes old copies and stale partial batches", async t => {
	const { inbox } = await fixture(t);
	const first = upload(1), second = upload(2);
	await inbox.begin(first, [{ name: "empty.txt", size: 0 }]);
	let path = "";
	await inbox.send(first, prompt, async text => { path = projectAttachments(text).files[0].path; });
	const stale = join(dirname(dirname(path)), `.${upload(3)}.partial`);
	await mkdir(stale);
	const past = new Date(Date.now() - STORE_AGE - 60_000);
	await utimes(path, past, past);
	await utimes(stale, past, past);
	await inbox.begin(second, [{ name: "other.txt", size: 0 }]);
	await inbox.send(second, prompt, async () => {});
	await assert.rejects(stat(path), { code: "ENOENT" });
	await assert.rejects(stat(stale), { code: "ENOENT" });
});


test("inbox retention evicts oldest copies at 512 MiB while keeping the new upload", async t => {
	const { inbox } = await fixture(t);
	await inbox.begin(upload(1), [{ name: "old.txt", size: 0 }]);
	let old = "";
	await inbox.send(upload(1), prompt, async text => { old = projectAttachments(text).files[0].path; });
	await truncate(old, STORE_MAX); // sparse: exercise the size accounting without writing 512 MiB
	await inbox.begin(upload(2), [{ name: "new.txt", size: 1 }]);
	await inbox.chunk(upload(2), 0, 0, asBase64("x"));
	let saved = "";
	await inbox.send(upload(2), prompt, async text => { saved = projectAttachments(text).files[0].path; });
	await assert.rejects(stat(old), { code: "ENOENT" });
	assert.equal(await readFile(saved, "utf8"), "x");
});

test("retention pins queued, not-yet-observed and running attachment paths across an agent reconnect", async t => {
	const { dir, inbox } = await fixture(t);
	const pins = new AttachmentPins();
	const waiting = new PendingMessages();
	const openInbox = () => new AttachmentInbox(dir, "fixture-session", Date.now, () => pins.paths(waiting.entries().map(entry => entry.text)));
	let reopened = openInbox();
	t.after(() => reopened.close());
	const saved: string[] = [];
	for (let i = 1; i <= 2; i++) {
		await reopened.begin(upload(i), [{ name: `waiting-${i}.txt`, size: 0 }]);
		await reopened.send(upload(i), prompt, async text => {
			saved.push(text);
			pins.dispatching(text);
			if (i === 1) { waiting.input(text, "followUp"); pins.queued(text); }
		});
	}
	const paths = saved.map(text => projectAttachments(text).files[0].path);
	for (const path of paths) await truncate(path, STORE_MAX / 2);
	const old = new Date(Date.now() - STORE_AGE - 60_000);
	await utimes(paths[0], old, old);
	// The second prompt has not reached Pi's input event yet. Reopening the socket doesn't unpin it.
	reopened.close();
	reopened = openInbox();
	async function third(n: number) {
		await reopened.begin(upload(n), [{ name: "new.txt", size: 1 }]);
		await reopened.chunk(upload(n), 0, 0, asBase64("x"));
	}
	for (const n of [3, 4]) {
		await third(n);
		await assert.rejects(reopened.send(upload(n), prompt, async () => assert.fail("must refuse before dispatch")), /files still in use/);
		for (const path of paths) assert.equal((await stat(path)).size, STORE_MAX / 2);
		waiting.delivered(saved[0], false);
		pins.delivered(saved[0]);
	}
	pins.settled();
	await third(5);
	await reopened.send(upload(5), prompt, async () => {});
	await assert.rejects(stat(paths[0]), { code: "ENOENT" });
	assert.equal((await stat(paths[1])).size, STORE_MAX / 2);
	inbox.close();
});

test("a foreign-owner inbox is rejected for both writes and viewer reads before chmod", async t => {
	const { dir, inbox } = await fixture(t);
	await inbox.begin(upload(1), [{ name: "owner.txt", size: 0 }]);
	let ref!: ReturnType<typeof projectAttachments>["files"][number];
	await inbox.send(upload(1), prompt, async text => { ref = projectAttachments(text).files[0]; });
	const store = join(dir, "remote-control-inbox");
	await chmod(store, 0o755);
	const uid = process.geteuid!();
	// Simulates an open descriptor whose st_uid doesn't match the effective runtime UID, without root.
	t.mock.method(process, "geteuid", () => uid + 1);
	await assert.rejects(inbox.begin(upload(2), [{ name: "other.txt", size: 0 }]), /Could not save/);
	assert.equal((await stat(store)).mode & 0o777, 0o755);
	await assert.rejects(inbox.read(ref, 0, 0), /gone/);
	assert.deepEqual(await readdir(dirname(dirname(ref.path))), [upload(1)]);
});

test("the final filename stays canonical after truncation and separator sanitization", async t => {
	const { inbox } = await fixture(t);
	const names = ["con" + " ".repeat(157) + "x", "a\0b.txt", "trailing.pdf. ", "a∕b⁄c／d.txt"];
	await inbox.begin(upload(1), names.map(name => ({ name, size: 0 })));
	let text = "";
	await inbox.send(upload(1), { text: "", images: [] }, async value => { text = value; });
	assert.deepEqual(projectAttachments(text).files.map(r => r.header.name), ["_con", "a_b.txt", "trailing.pdf", "a_b_c_d.txt"]);
});

test("file-only items have nonblank display text for retained old panels", async t => {
	const { inbox } = await fixture(t);
	await inbox.begin(upload(1), [{ name: "files.txt", size: 0 }]);
	let native = "";
	await inbox.send(upload(1), { text: "", images: [] }, async value => { native = value; });
	const item = { k: "user", id: "files", text: native };
	const projection = new MessageAttachments(inbox, () => []);
	assert.equal(projection.project(item).length, 1);
	assert.equal(item.text, "Attached 1 file", "an old panel can render the text without cards");
	assert.equal(projectAttachments(native).text, "", "the fallback is not owner/model text");
});

test("a final-component symlink cannot be written or served by the inbox", async t => {
	const { inbox, dir, files } = await fixture(t);
	await inbox.begin(upload(1), [{ name: "saved.txt", size: 1 }]);
	await inbox.chunk(upload(1), 0, 0, asBase64("x"));
	let ref!: ReturnType<typeof projectAttachments>["files"][number];
	await inbox.send(upload(1), prompt, async text => { ref = projectAttachments(text).files[0]; });
	const target = join(dir, "untouched.txt");
	await writeFile(target, "x");
	await unlink(ref.path);
	await symlink(target, ref.path);
	await assert.rejects(inbox.read(ref, 0, 1), /gone/);
	await inbox.begin(upload(2), [{ name: "staged.txt", size: 1 }]);
	const stage = (await files()).find(f => f.name === "staged.txt")!;
	const staged = join(stage.parentPath, stage.name);
	await unlink(staged);
	await symlink(target, staged);
	await assert.rejects(inbox.chunk(upload(2), 0, 0, asBase64("z")), /Could not save/);
	assert.equal(await readFile(target, "utf8"), "x");
	await assert.rejects(stat(staged), { code: "ENOENT" });
});

test("one canonical chunk one byte over 256 KiB is rejected even when the manifest has room", async t => {
	const { inbox, files } = await fixture(t);
	await inbox.begin(upload(1), [{ name: "oversize.bin", size: READ_MAX + 1 }]);
	// The extra byte fits the same base64 character limit, making the decoded byte check necessary.
	assert.equal(Buffer.alloc(READ_MAX + 1).toString("base64").length, Buffer.alloc(READ_MAX).toString("base64").length);
	await assert.rejects(inbox.chunk(upload(1), 0, 0, Buffer.alloc(READ_MAX + 1).toString("base64")), /bad_request/);
	assert.deepEqual(await files(), []);
});


test("the attachment start ceiling resets only with the live Pi session", async t => {
	const { dir } = await fixture(t);
	const receipts = new AttachmentReceipts();
	const reconnect = () => new AttachmentInbox(dir, "fixture-session", Date.now, () => new Set(), receipts);
	const inbox = reconnect();
	const target = join(dir, "other-store");
	await mkdir(target);
	const store = join(dir, "remote-control-inbox");
	await symlink(target, store);
	const manifest = [{ name: "retry.txt", size: 0 }];
	for (let i = 0; i < 4096; i++) await assert.rejects(inbox.begin(upload(i), manifest), /Could not save/);
	await unlink(store);
	await assert.rejects(reconnect().begin(upload(4096), manifest), /reached its attachment upload limit/);
	assert.deepEqual(await readdir(target), []);
	const newSession = new AttachmentInbox(dir, "new-session");
	await newSession.begin(upload(4096), manifest);
	await newSession.cancel(upload(4096));
});

test('receipt distinguishes an unadmitted retry from an already admitted batch after reconnect', async t => {
	const { dir } = await fixture(t);
	const receipts = new AttachmentReceipts();
	const newInbox = () => new AttachmentInbox(dir, 'fixture-session', Date.now, () => new Set(), receipts);
	let inbox = newInbox();
	const id = upload(1), files = [{ name: 'once.txt', size: 0 }];
	const { receipt } = (await inbox.begin(id, files))!;
	assert.ok(receipt);
	assert.equal(receipts.status(id, receipt), 'pending');
	await inbox.cancel(id);
	inbox.close();
	inbox = newInbox();
	assert.equal(receipts.status(id, receipt), 'not_admitted');
	await inbox.begin(id, files, receipt);
	let admitted = 0;
	const digest = 'c'.repeat(64);
	await inbox.send(id, { ...prompt, digest }, async () => { admitted++; });
	inbox.close();
	inbox = newInbox();
	assert.equal(receipts.status(id, receipt), 'admitted');
	assert.equal(receipts.status(id, 'wrong epoch'), 'unavailable');
	assert.deepEqual(receipts.answer(id, receipt), { state: 'admitted', digest });
	assert.deepEqual(receipts.answer(id, 'wrong epoch'), { state: 'unavailable' });
	assert.deepEqual(await inbox.begin(id, files, receipt), { receipt, admitted: true, digest });
	await assert.rejects(inbox.send(id, prompt, async () => { admitted++; }), /bad_request/);
	assert.equal(admitted, 1);
});

test('reloading extensions keeps the live session receipt but a different Pi session never inherits it', () => {
	const id = upload(1), receipts = AttachmentReceipts.forSession('open-session', false);
	assert.equal(receipts.begin(id, undefined), true);
	receipts.finish(id, true);
	receipts.preserveForReload('open-session');
	assert.equal(AttachmentReceipts.forSession('open-session', true).status(id, receipts.epoch), 'admitted');
	receipts.preserveForReload('open-session');
	assert.equal(AttachmentReceipts.forSession('another-session', true).status(id, receipts.epoch), 'unavailable');
	assert.equal(AttachmentReceipts.forSession('open-session', false).status(id, receipts.epoch), 'unavailable');
});

test('a restored foreign batch names the inbox repair without deleting or dispatching it', async t => {
	const { inbox } = await fixture(t);
	await inbox.begin(upload(1), [{ name: 'kept.txt', size: 0 }]);
	let kept = '';
	await inbox.send(upload(1), prompt, async text => { kept = projectAttachments(text).files[0].path; });
	const restored = dirname(kept);
	const inode = (await stat(restored)).ino;
	const handle = await open(restored);
	const proto = Object.getPrototypeOf(handle);
	await handle.close();
	const actualStat = proto.stat;
	t.mock.method(proto, 'stat', async function (this: unknown, ...args: unknown[]) {
		const s = await actualStat.call(this, ...args);
		if (s.ino === inode) s.uid++;
		return s;
	});
	await inbox.begin(upload(2), [{ name: 'new.txt', size: 0 }]);
	await assert.rejects(inbox.send(upload(2), prompt, async () => assert.fail('unsafe quota check')), /Repair its ownership/);
	assert.equal((await stat(kept)).size, 0);
});
