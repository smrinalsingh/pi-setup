import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { READ_MAX } from "../../lib/remote-control/files.ts";
import { SNAPSHOT_ITEMS, SNAPSHOT_MAX_BYTES } from "../../lib/remote-control/items.ts";
import { Transcript } from "../../lib/remote-control/transcript.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const pngBytes = Buffer.from(PNG, "base64");
const image = (data = PNG, mimeType = "image/png") => ({ type: "image", data, mimeType });
const entry = (id: string, content: unknown = [image()], role = "user") => ({ type: "message", id, message: { role, timestamp: 7, content } });
const FEATURES = ["user_files"];
const SENT_ID = `f${"0".repeat(32)}`;

function setup(features: string[] = FEATURES, store = true) {
	const branch: ReturnType<typeof entry>[] = [];
	const ops: any[] = [];
	const conn = { deliver: true };
	const tr = new Transcript({
		attached: () => true,
		streaming: () => false,
		branch: () => branch,
		userEntry: message => branch.find(e => e.message === message),
		send: op => { if (conn.deliver) ops.push(op); return conn.deliver; },
	});
	tr.negotiateFiles(features, store);
	return {
		tr, branch, conn, ops,
		add(e: ReturnType<typeof entry>) {
			tr.messageEnd(e.message);
			branch.push(e); // pi appends the live entry after message_end.
			tr.flushUser();
			return ops.at(-1)?.item;
		},
		snapshot() {
			tr.sendSnapshot(branch);
			return ops.at(-1)?.items;
		},
		async read(file: string, offset = 0, length = 1) {
			const { b64 } = await tr.readFileChunk({ file, offset, length }, store ? () => assert.fail("user images must not use the store") : undefined);
			return Buffer.from(b64, "base64");
		},
	};
}

const withoutId = ({ id: _, ...fields }: any) => fields;
const pngFile = { name: "image-1.png", type: "image/png", size: pngBytes.length, width: 1, height: 1 };

test("user_files independently gates live and snapshot cards, with no base64 in either op", () => {
	for (const features of [[], ["files"], FEATURES]) {
		const s = setup(features);
		const live = s.add(entry("u1", [{ type: "text", text: "look" }, image()]));
		s.branch.push(entry("u2", "a plain message"), entry("a1", [image()], "assistant"));
		const [snap, plain, assistant] = s.snapshot();
		assert.equal(snap.images, 1);
		assert.equal(snap.text, "look");
		assert.deepEqual(live, snap);
		assert.deepEqual(plain, { id: "u2", k: "user", ts: 7, text: "a plain message", images: 0 });
		assert.ok(!Object.hasOwn(assistant, "files"));
		assert.ok(!JSON.stringify(s.ops).includes(PNG));
		if (features === FEATURES) {
			assert.match(snap.files[0].id, /^m[0-9a-f]{32}$/);
			assert.deepEqual(snap.files.map(withoutId), [pngFile]);
		} else assert.ok(!Object.hasOwn(snap, "files"));
	}
});

test("user_files retains the first 12 image positions and the full count (1, 12 and 13 images)", () => {
	const s = setup();
	for (const n of [1, 12, 13]) {
		const item = s.add(entry(`u${n}`, Array.from({ length: n }, () => image())));
		assert.equal(item.images, n);
		assert.deepEqual(item.files.map((f: any) => f.name), Array.from({ length: Math.min(n, 12) }, (_, i) => `image-${i + 1}.png`));
		assert.equal(new Set(item.files.map((f: any) => f.id)).size, Math.min(n, 12));
	}
	const item = s.add(entry("mixed", [image("QUJD"), ...Array.from({ length: 12 }, () => image())]));
	assert.equal(item.images, 13);
	assert.equal(item.files.length, 11, "an invalid image still occupies its position within the first 12");
	assert.equal(item.files[0].name, "image-2.png");
	assert.equal(item.files.at(-1).name, "image-12.png");
});

test("user_files sniffs supported headers instead of mimeType and omits non-images", () => {
	const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
	const jpeg = Buffer.concat([Buffer.from("\xff\xd8\xff\xe1\x00\x40", "latin1"), Buffer.alloc(62), Buffer.from("\xff\xc0\0\x0b\x08\0\x05\0\x06\x01\x01\x11\0\xff\xd9", "latin1")]);
	const webp = Buffer.from("RIFF\x16\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0\x02\0\0\x03\0\0", "latin1");
	const s = setup();
	const item = s.add(entry("u1", [
		{ type: "text", text: "captions", data: PNG }, image("QUJD"), image(PNG, "image/svg+xml"),
		image(gif.toString("base64")), image(jpeg.toString("base64")), image(webp.toString("base64")),
	]));
	assert.equal(item.images, 5);
	assert.deepEqual(item.files.map(withoutId), [
		{ ...pngFile, name: "image-2.png" },
		{ name: "image-3.gif", type: "image/gif", size: gif.length, width: 1, height: 1 },
		{ name: "image-4.jpg", type: "image/jpeg", size: jpeg.length, width: 6, height: 5 },
		{ name: "image-5.webp", type: "image/webp", size: webp.length, width: 3, height: 4 },
	]);
});

test("user_files keeps image-2.png alone when the first image is omitted, naming it for the sniffed type", () => {
	const s = setup();
	const live = s.add(entry("sparse", [image("QUJD"), image(PNG, "image/jpeg")]));
	const [snap] = s.snapshot();
	assert.deepEqual(snap, live);
	assert.equal(snap.images, 2);
	assert.deepEqual(snap.files.map(withoutId), [{ ...pngFile, name: "image-2.png" }]);
});

test("user_files ids agree live, in later snapshots and after resuming persisted entries; identical images differ by entry", async () => {
	const s = setup();
	const one = s.add(entry("u1"));
	const two = s.add(entry("u2"));
	assert.notEqual(one.files[0].id, two.files[0].id);
	for (let i = 0; i < 2; i++) assert.deepEqual(s.snapshot(), [one, two]);
	s.tr.negotiateFiles(undefined);
	s.tr.negotiateFiles(FEATURES);
	await assert.rejects(s.read(one.files[0].id), /^Error: bad_request$/);
	assert.deepEqual(s.snapshot(), [one, two]);
	const resumed = setup();
	resumed.branch.push(...JSON.parse(JSON.stringify(s.branch)));
	assert.deepEqual(resumed.snapshot(), [one, two]);
	assert.deepEqual(await resumed.read(one.files[0].id, 0, pngBytes.length), pngBytes);
	resumed.tr.stop();
});

test("user_files does not announce under a temporary live item id", () => {
	const s = setup();
	const u = entry("u1");
	s.tr.messageEnd(u.message);
	s.tr.flushUser();
	assert.deepEqual(s.ops[0].item, { id: "l1", k: "user", ts: 7, text: "", images: 1 });
	s.branch.push(u);
	assert.match(s.snapshot()[0].files[0].id, /^m[0-9a-f]{32}$/);
});

test("user_files projects just a header, reads exact first, middle and short last chunks, and rechecks range and branch", async t => {
	const s = setup();
	const bytes = Buffer.concat([pngBytes, Buffer.alloc(READ_MAX, 0xab), Buffer.alloc(READ_MAX - pngBytes.length + 37, 0xcd)]);
	const encoded = bytes.toString("base64");
	let fullDecodes = 0;
	const from = Buffer.from;
	t.mock.method(Buffer, "from", (...args: any[]) => {
		if (args[0] === encoded) fullDecodes++;
		return Reflect.apply(from, Buffer, args);
	});
	const { id, size } = s.add(entry("u1", [image(encoded)])).files[0];
	assert.equal(s.snapshot()[0].files[0].id, id);
	assert.equal(fullDecodes, 0, "neither live nor snapshot projection decodes the whole image");
	assert.equal(size, 2 * READ_MAX + 37);
	const chunks = [await s.read(id, 0, READ_MAX), await s.read(id, READ_MAX, READ_MAX), await s.read(id, 2 * READ_MAX, 37)];
	assert.equal(fullDecodes, 1);
	assert.deepEqual(chunks.map(b => b.length), [READ_MAX, READ_MAX, 37]);
	assert.deepEqual(Buffer.concat(chunks), bytes);
	for (const [offset, length] of [[size, 1], [size - 1, 2], [-1, 1], [0.5, 1], [NaN, 1], [0, 0], [0, 1.5], [0, READ_MAX + 1]]) {
		await assert.rejects(s.read(id, offset, length), /^Error: bad_request$/);
	}
	await assert.rejects(s.read(`m${"0".repeat(32)}`), /^Error: bad_request$/);
	const u = s.branch.pop()!;
	await assert.rejects(s.read(id), /^Error: gone$/, "latest branch is checked even before the branch event");
	s.tr.branchChanged();
	await assert.rejects(s.read(id), /^Error: gone$/, "the last announced item is no longer on the branch");
	s.snapshot();
	s.branch.push(u);
	await assert.rejects(s.read(id), /^Error: bad_request$/, "replacement snapshot revoked the old announcement");
});

test("user_files never rebinds a previously announced id to a different block after a snapshot cut", async () => {
	const s = setup();
	const original = entry("u1", [image(Buffer.concat([pngBytes, Buffer.of(1)]).toString("base64"))]);
	const replacement = entry("u1", [image(Buffer.concat([pngBytes, Buffer.of(2)]).toString("base64"))]);
	const { id } = s.add(original).files[0];
	assert.deepEqual(await s.read(id, pngBytes.length), Buffer.of(1));
	s.branch.pop();
	assert.deepEqual(s.snapshot(), []);
	await assert.rejects(s.read(id), /^Error: bad_request$/, "the ordinary cut revokes the announcement");
	s.branch.push(replacement);
	assert.equal(s.snapshot()[0].files, undefined, "do not announce the same id for a different block");
	await assert.rejects(s.read(id), /^Error: gone$/);
	s.branch[0] = original;
	assert.equal(s.snapshot()[0].files, undefined, "an ambiguous id stays gone on this connection");
	await assert.rejects(s.read(id), /^Error: gone$/);
	s.tr.negotiateFiles(FEATURES);
	assert.equal(s.snapshot()[0].files[0].id, id, "a new connection has no conflicting binding");
});

test("user_files rejects a different current block before it can be announced", async () => {
	const s = setup();
	const { id } = s.add(entry("u1", [image(Buffer.concat([pngBytes, Buffer.of(1)]).toString("base64"))])).files[0];
	assert.deepEqual(await s.read(id, pngBytes.length), Buffer.of(1));
	s.branch[0] = entry("u1", [image(Buffer.concat([pngBytes, Buffer.of(2)]).toString("base64"))]);
	await assert.rejects(s.read(id, pngBytes.length), /^Error: gone$/);
});

test("user_files fails closed on duplicate user entries even if one is cut from the snapshot", async () => {
	const s = setup();
	const { id } = s.add(entry("duplicate")).files[0];
	await s.read(id); // A cache hit must still check for ambiguous entries.
	const later = s.add(entry("duplicate"));
	assert.equal(later.files, undefined, "do not announce the duplicate in the live add");
	await assert.rejects(s.read(id), /^Error: gone$/, "the matching entry is not unique");

	s.branch.splice(1, 0, ...Array.from({ length: SNAPSHOT_ITEMS - 1 }, (_, i) => entry(`text${i}`, "later")));
	const snap = s.snapshot();
	assert.equal(snap.length, SNAPSHOT_ITEMS);
	assert.equal(snap.at(-1).id, "duplicate");
	assert.equal(snap.at(-1).files, undefined);
	await assert.rejects(s.read(id), /^Error: gone$/);

	const restored = setup();
	restored.branch.push(...s.branch);
	assert.equal(restored.snapshot().at(-1).files, undefined, "also fail closed on a malformed restored branch");
});

test("user_files read detects duplicate user entries before any replacement add or snapshot", async () => {
	const s = setup();
	const original = entry("duplicate");
	const { id } = s.add(original).files[0];
	await s.read(id);
	s.branch.push({ ...original, message: { ...original.message } }); // The block itself still matches.
	await assert.rejects(s.read(id), /^Error: gone$/);
});

test("user_files rejects a stored block that cannot be read even if its header could be projected", async () => {
	const s = setup();
	const broken = PNG.slice(0, 45) + "!" + PNG.slice(46);
	const { id } = s.add(entry("u1", [image(broken)])).files[0];
	await assert.rejects(s.read(id), /^Error: gone$/);
});

test("user_files authorizes only successful live adds and actual snapshot contents after both cuts", async () => {
	const s = setup();
	const u = entry("u1");
	s.conn.deliver = false;
	s.add(u);
	const { id } = (s.tr.snapshot(s.branch).items[0].files as any[])[0];
	await assert.rejects(s.read(id), /^Error: bad_request$/, "neither the failed live send nor projection authorized it");
	s.snapshot();
	await assert.rejects(s.read(id), /^Error: bad_request$/, "failed snapshot did not authorize it either");
	s.conn.deliver = true;
	assert.equal(s.snapshot()[0].files[0].id, id);
	assert.deepEqual(await s.read(id), pngBytes.subarray(0, 1));
	for (const rest of [Array.from({ length: SNAPSHOT_ITEMS }, (_, i) => entry(`text${i}`, "later")), [entry("large", "a".repeat(SNAPSHOT_MAX_BYTES))]]) {
		s.branch.splice(1, Infinity, ...rest);
		assert.ok(!s.snapshot().some((i: any) => i.id === u.id));
		await assert.rejects(s.read(id), /^Error: bad_request$/, "cut from the frame even though still on the branch");
	}
});

test("user_files on win32 works with the send_file store switched off", async () => {
	const s = setup(["files", "user_files"], false); // Same negotiation and absent store as the extension on win32.
	assert.equal(s.tr.announcedFiles, undefined);
	const { id } = s.add(entry("u1")).files[0];
	assert.deepEqual(await s.read(id, 0, pngBytes.length), pngBytes);
	await assert.rejects(s.read(SENT_ID), /^Error: bad_request$/);
	s.tr.stop();
	await assert.rejects(s.read(id), /^Error: bad_request$/);
});

test("user_files only sniffs headers for the user items retained by the snapshot item-count cut", t => {
	const s = setup();
	s.branch.push(...Array.from({ length: 3 * SNAPSHOT_ITEMS }, (_, i) => entry(`u${i}`)));
	let sniffs = 0;
	const from = Buffer.from;
	t.mock.method(Buffer, "from", (...args: any[]) => {
		if (args[0] === PNG.slice(0, 40) && args[1] === "base64") sniffs++;
		return Reflect.apply(from, Buffer, args);
	});
	const snap = s.snapshot();
	assert.equal(snap.length, SNAPSHOT_ITEMS);
	assert.equal(snap[0].id, `u${2 * SNAPSHOT_ITEMS}`);
	assert.ok(snap.every((item: any) => item.files?.length === 1));
	assert.equal(sniffs, SNAPSHOT_ITEMS);
});

function countDecodes(t: TestContext, encoded: string[]): number[] {
	const decodes = encoded.map(() => 0);
	const from = Buffer.from;
	t.mock.method(Buffer, "from", (...args: any[]) => {
		const i = encoded.indexOf(args[0]);
		if (i !== -1) decodes[i]++;
		return Reflect.apply(from, Buffer, args);
	});
	return decodes;
}

test("user_files decodes each of four interleaved chunked reads just once", async t => {
	const s = setup();
	const size = 2 * 1024 * 1024;
	const bytes = Array.from({ length: 4 }, (_, i) => Buffer.concat([pngBytes, Buffer.alloc(size - pngBytes.length, i)]));
	const encoded = bytes.map(b => b.toString("base64"));
	const files = s.add(entry("u1", encoded.map(data => image(data)))).files;
	const decodes = countDecodes(t, encoded);
	for (let offset = 0; offset < size; offset += READ_MAX) {
		const length = Math.min(READ_MAX, size - offset);
		for (let i = 0; i < files.length; i++) {
			assert.deepEqual(await s.read(files[i].id, offset, length), bytes[i].subarray(offset, offset + length));
		}
	}
	assert.deepEqual(decodes, [1, 1, 1, 1]);
	s.tr.stop();
});

test("user_files evicts the least-recently used image at four entries and expires idle images", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const s = setup();
	const bytes = Array.from({ length: 5 }, (_, i) => Buffer.concat([pngBytes, Buffer.alloc(4, i)]));
	const encoded = bytes.map(b => b.toString("base64"));
	const files = s.add(entry("u1", encoded.map(data => image(data)))).files;
	const decodes = countDecodes(t, encoded);
	const read = async (i: number, start = pngBytes.length) =>
		assert.deepEqual(await s.read(files[i].id, start, 2), bytes[i].subarray(start, start + 2));
	for (const i of [0, 1, 2, 3]) await read(i);
	assert.deepEqual(decodes, [1, 1, 1, 1, 0]);
	t.mock.timers.tick(59_000);
	await read(0, pngBytes.length + 2);
	await read(4);
	await read(1); // Least-recently used image was evicted by the fifth.
	assert.deepEqual(decodes, [1, 2, 1, 1, 1]);
	t.mock.timers.tick(59_000);
	await read(0);
	assert.deepEqual(decodes, [1, 2, 1, 1, 1], "a recently used image survives");
	t.mock.timers.tick(1_000);
	await read(1);
	assert.deepEqual(decodes, [1, 3, 1, 1, 1], "idle for a minute, so decoded again");
	s.tr.stop();
});
