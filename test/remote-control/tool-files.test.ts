import assert from "node:assert/strict";
import { mkdtemp, open, rename, rm, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { FILE_MAX, READ_MAX, saveFile } from "../../lib/remote-control/files.ts";
import { SNAPSHOT_ITEMS, SNAPSHOT_MAX_BYTES } from "../../lib/remote-control/items.ts";
import { clipEditDiff, TOOL_FILE_ITEM_MAX } from "../../lib/remote-control/tool-files.ts";
import { Transcript } from "../../lib/remote-control/transcript.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const pngBytes = Buffer.from(PNG, "base64");
const gifBytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const image = (data = PNG, mimeType = "image/png") => ({ type: "image", data, mimeType });
const text = (text: string) => ({ type: "text", text });
const toolFields = ({ file, images, editDiff }: any) => ({ ...(file && { file }), ...(images && { images }), ...(editDiff && { editDiff }) });
const asciiSize = (value: unknown) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, "\\u0000").length;
const patch = "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n";
const features = ["tool_files"];
type Spec = { name: string; path?: unknown; content?: unknown; details?: unknown; isError?: boolean; parentToolCallId?: string; toolName?: string };

function setup(opts: { features?: string[]; cwd?: string; store?: boolean; sessionId?: string; deviceId?: string } = {}) {
	const branch: any[] = [], ops: any[] = [];
	const builtins = new Set(["read", "write", "edit"]);
	const scope = { deviceId: opts.deviceId ?? "device", sessionId: opts.sessionId ?? "session", cwd: opts.cwd ?? tmpdir() };
	const state = { deliver: true, attached: true };
	const tr = new Transcript({
		attached: () => state.attached, streaming: () => true, branch: () => branch,
		builtinFileTools: () => builtins,
		userEntry: message => branch.find(e => e.message === message),
		send: op => { if (state.deliver) ops.push(op); return state.deliver; },
	});
	const negotiate = (f = opts.features ?? features) => tr.negotiateFiles(f, opts.store ?? true, scope);
	negotiate();
	let seq = 0;
	function batch(specs: Spec[]) {
		const id = `batch${++seq}`;
		const calls = specs.map(({ name, path, parentToolCallId }, n) => ({ type: "toolCall", id: `${id}-call${n}`, name, arguments: { path }, parentToolCallId }));
		const message = { role: "assistant", content: calls };
		const assistant = { type: "message", id, message };
		const results = specs.map((s, n) => ({ type: "message", id: `${id}-result${n}`, message: {
			role: "toolResult", toolCallId: calls[n].id, toolName: s.toolName ?? s.name, content: s.content ?? [text("saved output")],
			details: s.details, isError: !!s.isError, timestamp: seq * 1000 + n,
		} }));
		const ids = results.map(r => r.id);
		const begin = () => {
			tr.messageStart(message);
			tr.messageEnd(message);
			branch.push(assistant);
			for (const call of calls) if (call.type === "toolCall" && !call.parentToolCallId) {
				tr.toolStart(call.id, call.name);
				tr.toolResult(call.id, call.arguments.path);
			}
		};
		const save = () => { branch.push(...results); tr.finishToolBatch(assistant.id, ids); };
		return { assistant, calls, results, ids, begin, save, append: () => branch.push(assistant, ...results) };
	}
	const snap = () => { tr.sendSnapshot(branch); return ops.at(-1); };
	const stat = (file: string) => tr.statFile({ file });
	const read = async (file: string, offset = 0, length = 1, rev?: string, storeDir?: () => string) =>
		Buffer.from((await tr.readFileChunk({ file, offset, length, rev }, storeDir)).b64, "base64");
	return { tr, branch, ops, builtins, state, negotiate, batch, snap, stat, read };
}

async function scratch(t: TestContext): Promise<string> {
	const cwd = await mkdtemp(join(tmpdir(), "rc-tool-files-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	return cwd;
}

const blocksIn = (frame: any) => frame.items.flatMap((i: any) => i.blocks ?? []);

test("tool_files gates both saved tool patches and snapshot fields, regardless of other features", () => {
	for (const available of [["files", "user_files"], features]) {
		const s = setup({ features: available });
		const batch = s.batch([
			{ name: "read", path: "sub/../report.txt" },
			{ name: "edit", path: "@report.txt", details: { patch, diff: "not unified" } },
			{ name: "write", path: "other.txt" },
		]);
		batch.begin();
		for (const call of batch.calls) {
			s.tr.toolUpdate(call.id, { content: [image()], details: { patch } }, call.name);
			s.tr.toolEnd(call.id, { content: [image()], details: { patch } }, false, 15, call.name);
		}
		assert.ok(s.ops.every(op => !op.toolFiles && !Object.keys(toolFields(op)).length));
		const start = s.ops.length;
		batch.save();
		const live = s.ops.slice(start);
		const snap = s.snap();
		const [read, edit, write] = blocksIn(snap);
		if (available === features) {
			assert.deepEqual(live.slice(0, -1), [read, edit, write].map(b => ({ t: "tool", id: b.id, ...toolFields(b) })));
			assert.deepEqual(live.at(-1), { t: "tool_files", toolFiles: snap.toolFiles });
			assert.deepEqual(read.file, { id: edit.file.id, name: "report.txt", path: "report.txt", kind: "path" });
			assert.match(read.file.id, /^p[0-9a-f]{32}$/);
			assert.deepEqual(edit.editDiff, { text: patch, cut: false });
			assert.equal(write.file.name, "other.txt");
		} else {
			assert.deepEqual(live, []);
			assert.ok(!Object.hasOwn(snap, "toolFiles"));
			assert.deepEqual([read, edit, write].map(toolFields), [{}, {}, {}]);
		}
	}
});

test("tool_files only projects successful matching top-level calls; observed overrides stay excluded across registry changes", () => {
	const s = setup();
	s.builtins.delete("read");
	const old = s.batch([{ name: "read", path: "existing.txt" }]);
	old.append();
	assert.deepEqual(s.snap().toolFiles.files, [], "historical read while a custom read is installed");
	const batch = s.batch([
		{ name: "read", path: "override.txt", content: [image()] },
		{ name: "write", path: "failed", isError: true },
		{ name: "edit", path: "nested", parentToolCallId: "parent", details: { patch } },
		{ name: "write", path: "unmatched", toolName: "edit" },
		{ name: "write", path: "still-builtin" },
		{ name: "bash", path: "shell" },
		{ name: "edit", path: "no\0path", details: { diff: "legacy diff" } },
		{ name: "edit", path: "no-patch" },
	]);
	batch.begin();
	s.builtins.add("read");
	s.builtins.delete("write");
	batch.save();
	s.branch.push({ type: "branch_summary", id: "summary", summary: "Read and wrote other files", details: { readFiles: ["other.txt"] } });
	const snap = s.snap();
	assert.deepEqual(blocksIn(snap).map(b => b.file?.name ?? b.images ?? b.editDiff), ["existing.txt", undefined, undefined, undefined, undefined, "still-builtin", undefined, undefined, "no-patch"]);
	assert.deepEqual(snap.toolFiles.files.map((f: any) => f.file.name), ["no-patch", "still-builtin", "existing.txt"]);
	s.negotiate();
	assert.deepEqual(blocksIn(s.snap()).map(b => b.file?.name), ["existing.txt", undefined, undefined, undefined, undefined, "still-builtin", undefined, undefined, "no-patch"]);
});

test("tool_files does not guess a live built-in path if tool_result did not provide one", () => {
	const s = setup();
	const batch = s.batch([{ name: "write", path: "saved.txt" }]);
	s.branch.push(batch.assistant);
	s.tr.toolStart(batch.calls[0].id, "write");
	s.tr.toolResult(batch.calls[0].id, undefined);
	batch.save();
	assert.deepEqual(s.snap().toolFiles.files, []);
	s.negotiate();
	assert.equal(blocksIn(s.snap())[0].file, undefined);
	const resumed = setup();
	resumed.branch.push(...JSON.parse(JSON.stringify(s.branch)));
	assert.equal(blocksIn(resumed.snap())[0].file.name, "saved.txt", "saved history still uses the saved argument");
});

test("tool_files read images use persisted bytes, with stable ids in live patches, snapshots, reconnect and resume", async () => {
	const s = setup({ features: ["files", "tool_files"], store: false });
	const batch = s.batch([{ name: "read", path: "@shot.jpeg", content: [text("read image"), image(PNG, "text/plain")] }]);
	batch.begin();
	s.tr.toolEnd(batch.calls[0].id, { content: [image(gifBytes.toString("base64"))] }, false, 1, "read");
	assert.ok(!s.ops.at(-1).images);
	s.tr.finishToolBatch(batch.assistant.id, batch.ids);
	assert.ok(!s.ops.some(op => op.images), "an entry id is not enough before the result appears on the branch");
	batch.save();
	const op = s.ops.find(op => op.images);
	const [file] = op.images;
	assert.equal(op.id, batch.calls[0].id);
	assert.match(file.id, /^r[0-9a-f]{32}$/);
	assert.deepEqual(file, { id: file.id, name: "shot.png", type: "image/png", size: pngBytes.length, width: 1, height: 1 });
	for (let i = 0; i < 2; i++) assert.deepEqual(blocksIn(s.snap())[0].images, [file]);
	assert.ok(!JSON.stringify(s.ops).includes(PNG));
	assert.deepEqual(await s.read(file.id, 0, file.size), pngBytes);
	s.negotiate();
	await assert.rejects(s.read(file.id), /^Error: bad_request$/);
	assert.deepEqual(blocksIn(s.snap())[0].images, [file]);
	const resumed = setup();
	resumed.branch.push(...JSON.parse(JSON.stringify(s.branch)));
	assert.deepEqual(blocksIn(resumed.snap())[0].images, [file]);
	assert.deepEqual(await resumed.read(file.id, 3, 10), pngBytes.subarray(3, 13));
	await s.read(file.id); // Removing the result must also invalidate a cache hit.
	s.branch.pop();
	await assert.rejects(s.read(file.id), /^Error: gone$/);
	s.tr.stop();
	resumed.tr.stop();
});

test("tool_files read skips invalid image blocks and never falls back to a path for an omitted or invalid image", async () => {
	const s = setup();
	const gif = image(gifBytes.toString("base64"), "image/jpeg");
	const badTail = image(PNG.slice(0, 45) + "!" + PNG.slice(46));
	s.batch([
		{ name: "read", path: "mixed.jpg", content: [image("!"), gif, text("between"), image(), image("QUJD"), ...Array.from({ length: 11 }, () => image())] },
		{ name: "read", path: "bad.png", content: [image("QUJD", "image/png"), image(""), image("invalid!")] },
		{ name: "read", path: "omitted.png", content: [text("Read image file [image/png]\n[Image omitted: could not be converted to a supported inline image format.]")] },
		{ name: "read", path: "broken.png", content: [badTail] },
		{ name: "read", path: "notes.txt", content: [text("Read image file [image/png] is the caption Pi uses.")] },
	]).append();
	const snap = s.snap(), [mixed, invalid, omitted, broken, plain] = blocksIn(snap);
	assert.equal(mixed.images.length, 12);
	assert.equal(new Set(mixed.images.map((f: any) => f.id)).size, 12);
	assert.equal(mixed.images[0].name, "mixed.gif");
	assert.equal(mixed.images[1].name, "mixed.png");
	assert.equal(mixed.file, undefined);
	assert.deepEqual(toolFields(invalid), {});
	assert.deepEqual(toolFields(omitted), {});
	assert.equal(plain.file.name, "notes.txt");
	assert.equal(snap.toolFiles.files.length, 14);
	await assert.rejects(s.read(broken.images[0].id), /^Error: gone$/, "read validates all base64, not only the header");
});

test("tool_files and user_files share the four-image decode cache without decoding whole bodies at projection", async t => {
	const s = setup({ features: ["user_files", "tool_files"] });
	const data = Array.from({ length: 5 }, (_, i) => Buffer.concat([pngBytes, Buffer.alloc(256, i)]).toString("base64"));
	s.branch.push({ type: "message", id: "u", message: { role: "user", content: data.slice(0, 4).map(d => image(d)) } });
	s.batch([{ name: "read", path: "file.png", content: [image(data[4])] }]).append();
	const from = Buffer.from, decodes: string[] = [];
	t.mock.method(Buffer, "from", (...args: unknown[]) => {
		if (typeof args[0] === "string" && data.includes(args[0])) decodes.push(args[0]);
		return Reflect.apply(from, Buffer, args);
	});
	const snap = s.snap(), m = snap.items[0].files, [r] = blocksIn(snap)[0].images;
	assert.deepEqual(decodes, []);
	for (const file of [...m, r, r, m[0]]) await s.read(file.id);
	assert.deepEqual(decodes, [...data, data[0]]);
	s.tr.stop();
});

test("tool_files images reject a conflicting saved block under a previously announced id", async () => {
	const s = setup();
	const batch = s.batch([{ name: "read", path: "a.png", content: [image()] }]);
	batch.append();
	const { id } = blocksIn(s.snap())[0].images[0];
	await s.read(id);
	const old = s.branch.pop();
	s.branch.push({ ...old, message: { ...old.message, content: [image(gifBytes.toString("base64"))] } });
	assert.ok(!blocksIn(s.snap())[0].images);
	await assert.rejects(s.read(id), /^Error: gone$/);
	s.tr.stop();
});

test("tool_files clipEditDiff keeps exactly 240 lines at the escaped byte boundary, with or without a final LF", () => {
	const head = "line\n".repeat(239), escaped = '🫖\u007f"\\\t\x02'.repeat(220);
	for (const end of ["", "\n"]) {
		const short = `${head}last${end}`;
		assert.deepEqual(clipEditDiff(short), { text: short, cut: false });
		const padding = 8192 - asciiSize({ text: head + escaped + end, cut: false });
		const exact = head + escaped + "a".repeat(padding) + end;
		assert.deepEqual(clipEditDiff(exact), { text: exact, cut: false });
		assert.equal(asciiSize(clipEditDiff(exact)), 8192);
		assert.deepEqual(clipEditDiff(head + "a" + exact.slice(head.length)), { text: head, cut: true });
		assert.deepEqual(clipEditDiff(`${head}last\nextra${end}`), { text: `${head}last\n`, cut: true });
	}
	const fillsCut = head + escaped + "a".repeat(8192 - asciiSize({ text: head + escaped + "\n", cut: true })) + "\n";
	assert.deepEqual(clipEditDiff(fillsCut + "extra"), { text: fillsCut, cut: true });
	const cut = clipEditDiff(`--- old\n${escaped}\n${escaped}`);
	assert.deepEqual(cut, { text: `--- old\n${escaped}\n`, cut: true });
	assert.ok(asciiSize(cut) <= 8192);
	assert.deepEqual(clipEditDiff(`${"x".repeat(1_000_000)}\n+tail`), { text: "", cut: true });
	assert.deepEqual(clipEditDiff(`--- old\n${"x".repeat(1_000_000)}\n+tail`), { text: "--- old\n", cut: true });
});

test("tool_files enforces the assistant-item budget in live and snapshots: diffs, images, then paths, oldest first", () => {
	const edit: Spec = { name: "edit", path: "changed", details: { patch: `+${"x".repeat(7000)}` } };
	const img = (i: number): Spec => ({ name: "read", path: `${"é".repeat(244)}${i}.png`, content: [image()] });
	const path = (i: number): Spec => ({ name: "write", path: `${"é".repeat(850)}/last${i}` });
	const cases: [Spec[], "editDiff" | "images" | "file", number, number][] = [
		[[...Array.from({ length: 20 }, (_, i) => ({ ...edit, path: `edit${i}` })), img(0), path(0)], "editDiff", 0, 19],
		[[edit, ...Array.from({ length: 100 }, (_, i) => img(i)), path(0)], "images", 1, 100],
		[[edit, img(0), ...Array.from({ length: 30 }, (_, i) => path(i))], "file", 2, 31],
	];
	for (const [specs, dropped, oldest, newest] of cases) {
		const s = setup();
		const batch = s.batch(specs);
		batch.begin();
		// Save in reverse order so branch order isn't confused with content-block order for this budget.
		batch.results.reverse();
		batch.save();
		const live = s.ops.filter(op => op.t === "tool" && Object.keys(toolFields(op)).length);
		const snap = s.snap(), blocks = blocksIn(snap);
		assert.ok(blocks.reduce((bytes: number, b: any) => bytes + Math.max(0, asciiSize(toolFields(b)) - 1), 0) <= TOOL_FILE_ITEM_MAX);
		assert.equal(blocks[oldest][dropped], undefined);
		assert.ok(blocks[newest][dropped]);
		if (dropped !== "editDiff") assert.equal(blocks[0].editDiff, undefined);
		if (dropped === "file") assert.equal(blocks[1].images, undefined);
		else assert.ok(blocks.at(-1).file, "path survives before any images or edit diffs");
		assert.equal(snap.toolFiles.files.length, specs.length, "independent catalog keeps eligible links cut from the item");
		assert.deepEqual(live.map(fields => toolFields(fields)), blocks.map(toolFields).filter((fields: any) => Object.keys(fields).length));
	}
});

test("tool_files leaves headroom for the existing full item limit in live patches and snapshots", () => {
	const s = setup();
	const edit = s.batch([{ name: "edit", path: "a", details: { patch: "+" + "x".repeat(8000) } }]);
	const full = "á".repeat(512_000), almost = "á".repeat(24_300);
	edit.assistant.message.content.unshift(text(full) as any, text(full) as any, text(almost) as any);
	edit.begin();
	edit.save();
	const live = s.ops.find(op => op.t === "tool" && op.file);
	assert.ok(live?.file);
	assert.equal(live.editDiff, undefined);
	const snap = s.snap(), block = blocksIn(snap).at(-1);
	assert.ok(asciiSize(snap.items[0]) <= 6 * 1024 * 1024);
	assert.deepEqual(toolFields(block), { file: live.file });
});

test("tool_files catalog groups distinct versions by absolute path, dedupes latest path touches, and changes only when needed", async t => {
	const cwd = await scratch(t);
	const s = setup({ cwd, features: ["files", "tool_files"] });
	const path = join(cwd, "plot.png");
	await writeFile(path, pngBytes);
	const file = await saveFile(cwd, cwd, path);
	const batch = s.batch([
		{ name: "read", path: "plot.png" },
		{ name: "read", path: "@plot.png", content: [image()] },
		{ name: "send_file", path, details: { file } },
		{ name: "read", path: "sub/../plot.png", content: [image()] },
		{ name: "edit", path, details: { patch } },
		{ name: "write", path: "other/plot.png" },
	]);
	batch.begin();
	batch.save();
	const catalog = s.ops.at(-1).toolFiles;
	assert.deepEqual(catalog.files.map((r: any) => r.source), ["write", "edit", "read", "send_file", "read"]);
	assert.deepEqual(catalog.files.map((r: any) => r.at), [1005, 1004, 1003, 1002, 1001]);
	assert.equal(catalog.omitted, 0);
	assert.match(catalog.files[1].key, /^g[0-9a-f]{32}$/);
	assert.notEqual(catalog.files[0].key, catalog.files[1].key, "basename alone is not a grouping key");
	assert.ok(catalog.files.slice(1).every((r: any) => r.key === catalog.files[1].key && r.path === "plot.png"));
	assert.notEqual(catalog.files[2].file.id, catalog.files[4].file.id);
	assert.deepEqual(s.snap().toolFiles, catalog);
	const count = s.ops.filter(op => op.t === "tool_files").length;
	const none = s.batch([{ name: "bash", path }]);
	none.append();
	s.tr.finishToolBatch(none.assistant.id, none.ids);
	assert.equal(s.ops.filter(op => op.t === "tool_files").length, count);
	assert.deepEqual(s.snap().toolFiles, catalog);
	for (let i = 0; i < SNAPSHOT_ITEMS; i++) s.branch.push({ id: `later${i}`, type: "message", message: { role: "user", content: "later" } });
	const cut = s.snap();
	assert.equal(blocksIn(cut).length, 0);
	assert.deepEqual(cut.toolFiles, catalog);
	assert.deepEqual(await s.read(file.id, 0, pngBytes.length, undefined, () => cwd), pngBytes);
	assert.deepEqual(await s.read(catalog.files[2].file.id, 0, pngBytes.length), pngBytes);
	s.tr.stop();
});

test("tool_files includes sent copies without the files feature, but only with a store", async t => {
	const cwd = await scratch(t), path = join(cwd, "copy.txt");
	await writeFile(path, "copy");
	const file = await saveFile(cwd, cwd, path);
	for (const store of [true, false]) {
		const s = setup({ cwd, store });
		const batch = s.batch([{ name: "send_file", path, details: { file } }]);
		batch.begin();
		batch.save();
		const delta = s.ops.findLast(op => op.t === "tool_files");
		const snap = s.snap();
		assert.deepEqual(delta.toolFiles, snap.toolFiles);
		assert.equal(blocksIn(snap)[0].file, undefined);
		assert.deepEqual(snap.toolFiles.files.map((row: any) => row.file), store ? [file] : []);
		if (store) assert.equal((await s.read(file.id, 0, file.size, undefined, () => cwd)).toString(), "copy");
		else await assert.rejects(s.read(file.id, 0, file.size), /^Error: bad_request$/);
	}
});

test("tool_files revalidates a catalog-only sent copy after I/O across announcements but not reconnects", async t => {
	const cwd = await scratch(t), path = join(cwd, "copy.txt");
	const s = setup({ cwd });
	await writeFile(path, "copy");
	const file = await saveFile(cwd, cwd, path);
	s.batch([{ name: "send_file", path, details: { file } }]).append();
	s.snap();
	const read = () => s.read(file.id, 0, file.size, undefined, () => cwd);
	const probe = await open(path, "r");
	const proto = Object.getPrototypeOf(probe), original = proto.read;
	await probe.close();
	let duringRead: () => void;
	t.mock.method(proto, "read", async function (this: unknown, ...args: unknown[]) {
		const result = await Reflect.apply(original, this, args);
		duringRead();
		return result;
	});
	duringRead = () => {
		const newer = s.batch([{ name: "write", path: "unrelated.txt" }]);
		newer.append();
		s.tr.finishToolBatch(newer.assistant.id, newer.ids);
		assert.deepEqual(s.ops.at(-1).toolFiles.files.map((row: any) => row.file.name), ["unrelated.txt", "copy.txt"]);
	};
	assert.equal((await read()).toString(), "copy");
	duringRead = () => { s.negotiate(); s.snap(); };
	await assert.rejects(read(), /^Error: bad_request$/, "a new connection cannot inherit an in-flight read");
	duringRead = () => { s.branch.length = 0; s.tr.branchChanged(); };
	await assert.rejects(read(), /^Error: gone$/, "the old catalog alone is not branch authority");
});

test("tool_files caps deduped catalog size and entry count and reserves snapshot frame bytes", () => {
	for (const large of [false, true]) {
		const s = setup();
		const ids: string[] = [];
		for (let i = 0; i < 520; i++) {
			const path = `${large ? "é".repeat(990) : ""}${i}`;
			const batch = s.batch([{ name: "write", path }, { name: "edit", path }]);
			batch.append();
			ids.push(path);
		}
		const snap = s.snap(), { files, omitted } = snap.toolFiles;
		assert.equal(files.length + omitted, 520);
		assert.deepEqual(files.map((r: any) => r.path), ids.reverse().slice(0, files.length));
		assert.ok(files.every((r: any) => r.source === "edit"));
		assert.ok(asciiSize(snap.toolFiles) <= 512 * 1024);
		if (large) {
			assert.ok(files.length < 512);
			assert.equal(asciiSize({ files: [...files, files.at(-1)], omitted: omitted - 1 }) > 512 * 1024, true);
		} else assert.equal(files.length, 512);
		s.branch.push({ type: "message", id: "big", message: { role: "user", content: "x".repeat(SNAPSHOT_MAX_BYTES - 300) } });
		const fit = s.snap();
		assert.ok(fit.items.length === 0 && Buffer.byteLength(JSON.stringify(fit)) < SNAPSHOT_MAX_BYTES);
		assert.deepEqual(fit.toolFiles, snap.toolFiles);
	}
});

test("tool_files branch snapshots remove rewound touches and forks keep inherited links", async t => {
	const cwd = await scratch(t);
	const s = setup({ cwd });
	const older = s.batch([{ name: "write", path: "a" }, { name: "read", path: "image.png", content: [image()] }]);
	const newer = s.batch([{ name: "write", path: "b" }]);
	older.append();
	newer.append();
	await writeFile(join(cwd, "b"), "B");
	const initial = s.snap(), [b, r, a] = initial.toolFiles.files.map((r: any) => r.file);
	const fork = setup({ cwd, sessionId: "fork" });
	fork.branch.push(...JSON.parse(JSON.stringify(s.branch)));
	const inherited = fork.snap().toolFiles;
	assert.deepEqual(inherited.files.map((r: any) => r.file.name), ["b", "image.png", "a"]);
	assert.equal(inherited.files[1].file.id, r.id);
	assert.notEqual(inherited.files[2].file.id, a.id, "p IDs are session scoped");
	s.branch.splice(3);
	s.tr.branchChanged();
	await assert.rejects(s.stat(b.id), /^Error: gone$/);
	const rewound = s.snap();
	assert.deepEqual(rewound.toolFiles.files.map((r: any) => r.file.id), [r.id, a.id]);
	await assert.rejects(s.stat(b.id), /^Error: gone$/);
	s.branch.push({ type: "compaction", id: "compact", summary: "earlier messages" });
	assert.deepEqual(s.snap().toolFiles, rewound.toolFiles);
});

test("tool_files reuses the current-leaf join and invalidates an in-flight path read on branch change", async t => {
	const cwd = await scratch(t), path = join(cwd, "joined.txt"), s = setup({ cwd });
	await writeFile(path, "joined");
	const before = s.batch([{ name: "bash" }]);
	before.append();
	const touch = s.batch([{ name: "write", path }]);
	touch.append();
	const linkParents = () => s.branch.forEach((entry, i) => { entry.parentId = s.branch[i - 1]?.id ?? null; });
	linkParents();
	let scans = 0;
	s.tr.opts.branch = () => { scans++; return s.branch; };
	s.tr.opts.branchCursor = () => ({ leaf: s.branch.at(-1), entry: id => s.branch.find(e => e.id === id) });
	s.negotiate();
	const { id } = blocksIn(s.snap()).at(-1).file;
	const meta = await s.stat(id);
	const unrelated = s.batch([{ name: "bash" }]);
	unrelated.append();
	linkParents();
	s.tr.finishToolBatch(unrelated.assistant.id, unrelated.ids);
	assert.equal((await s.read(id, 0, meta.size, meta.rev)).toString(), "joined");
	assert.equal(scans, 0, "untouched leaf and ordinary appends use the cached join and parent links");
	const duplicate = { ...touch.results[0], id: "duplicate", parentId: s.branch.at(-1).id };
	s.branch.push(duplicate);
	await assert.rejects(s.stat(id), /^Error: gone$/, "a later duplicate result invalidates the prior join");
	s.branch.pop();
	s.tr.branchChanged();
	s.snap();
	const probe = await open(path, "r"), proto = Object.getPrototypeOf(probe), read = proto.read;
	await probe.close();
	t.mock.method(proto, "read", async function (this: unknown, ...args: unknown[]) {
		const result = await Reflect.apply(read, this, args);
		s.branch.splice(2);
		s.tr.branchChanged();
		return result;
	});
	await assert.rejects(s.read(id, 0, meta.size, meta.rev), /^Error: gone$/);
});

test("tool_files does not authorize a projected, failed, or queued frame until actually sent", async t => {
	const cwd = await scratch(t);
	const s = setup({ cwd });
	await writeFile(join(cwd, "a"), "a");
	const batch = s.batch([{ name: "read", path: "a" }, { name: "read", path: "image.png", content: [image()] }]);
	const user = { role: "user", content: "inspect the files" };
	s.tr.messageEnd(user);
	s.branch.push({ type: "message", id: "u", message: user });
	batch.begin();
	batch.save();
	const [p, r] = blocksIn(s.tr.snapshot(s.branch));
	await assert.rejects(s.stat(p.file.id), /^Error: bad_request$/);
	await assert.rejects(s.read(r.images[0].id), /^Error: bad_request$/);
	s.state.deliver = false;
	s.tr.flushUser();
	s.snap();
	await assert.rejects(s.stat(p.file.id), /^Error: bad_request$/);
	await assert.rejects(s.read(r.images[0].id), /^Error: bad_request$/);
	s.state.deliver = true;
	s.snap();
	assert.equal((await s.stat(p.file.id)).size, 1);
	assert.deepEqual(await s.read(r.images[0].id), pngBytes.subarray(0, 1));
	s.tr.stop();
});

test("tool_files file_stat and file_read support current regular files and symlinks with the send_file store off", async t => {
	const cwd = await scratch(t);
	const s = setup({ cwd, features: ["files", "tool_files"], store: false });
	await writeFile(join(cwd, "file.txt"), pngBytes);
	await symlink(join(cwd, "file.txt"), join(cwd, "link"));
	await writeFile(join(cwd, "long.txt"), "a".repeat(READ_MAX) + "b\n");
	s.batch([{ name: "write", path: "file.txt" }, { name: "read", path: "link" }, { name: "edit", path: "long.txt" }]).append();
	const [file, link, long] = blocksIn(s.snap()).map(b => b.file.id);
	for (const id of [file, link]) {
		const meta = await s.stat(id);
		assert.match(meta.rev, /^[0-9a-f]{32}$/);
		assert.deepEqual(meta, { size: pngBytes.length, type: "image/png", width: 1, height: 1, rev: meta.rev });
		assert.deepEqual(await s.read(id, 0, meta.size, meta.rev), pngBytes);
	}
	const meta = await s.stat(long);
	assert.equal(meta.type, "text/plain");
	assert.equal(meta.size, READ_MAX + 2);
	assert.equal((await s.read(long, 0, READ_MAX, meta.rev)).toString(), "a".repeat(READ_MAX));
	assert.equal((await s.read(long, READ_MAX, 2, meta.rev)).toString(), "b\n");
	for (const [offset, length, rev] of [[0, 1, undefined], [0, 1, "bad"], [0, 0, meta.rev], [-1, 1, meta.rev], [0, READ_MAX + 1, meta.rev], [meta.size, 1, meta.rev]] as const) {
		await assert.rejects(s.read(long, offset, length, rev), /^Error: bad_request$/);
	}
	const forged = `p${"f".repeat(32)}`;
	await assert.rejects(s.stat(forged), /^Error: bad_request$/);
	await assert.rejects(s.read(forged, 0, 1, meta.rev), /^Error: bad_request$/);
});

test("tool_files file_stat distinguishes missing, directory, oversized and empty paths", async t => {
	const cwd = await scratch(t);
	const s = setup({ cwd });
	await writeFile(join(cwd, "big"), "");
	await truncate(join(cwd, "big"), FILE_MAX + 1);
	await writeFile(join(cwd, "empty"), "");
	s.batch(["missing", ".", "big", "empty"].map(path => ({ name: "write", path }))).append();
	const [missing, dir, big, empty] = blocksIn(s.snap()).map(b => b.file.id);
	await assert.rejects(s.stat(missing), /^Error: gone$/);
	await assert.rejects(s.stat(dir), /^Error: gone$/);
	await assert.rejects(s.stat(big), /^Error: too_large$/);
	const meta = await s.stat(empty);
	assert.equal(meta.size, 0);
	assert.equal(meta.type, "text/plain");
	await assert.rejects(s.read(empty, 0, 1, meta.rev), /^Error: bad_request$/);
});

test("tool_files file_read rejects revisions after size changes, same-size writes, inode replacements and deletions", async t => {
	const cwd = await scratch(t), path = join(cwd, "changing");
	const s = setup({ cwd });
	await writeFile(path, "abcdefghijkl");
	s.batch([{ name: "edit", path: "changing" }]).append();
	const { id } = blocksIn(s.snap())[0].file;
	const original = await s.stat(id);
	assert.equal((await s.read(id, 0, 3, original.rev)).toString(), "abc");
	await truncate(path, original.size - 1);
	await assert.rejects(s.read(id, 3, 3, original.rev), /^Error: changed$/);
	const shorter = await s.stat(id);
	await writeFile(path, "z".repeat(shorter.size));
	await utimes(path, 2, 2);
	await assert.rejects(s.read(id, 3, 3, shorter.rev), /^Error: changed$/);
	const rewritten = await s.stat(id);
	await writeFile(join(cwd, "replacement"), "r".repeat(rewritten.size));
	await utimes(join(cwd, "replacement"), 2, 2);
	await rename(join(cwd, "replacement"), path);
	await assert.rejects(s.read(id, 3, 3, rewritten.rev), /^Error: changed$/);
	const fresh = await s.stat(id);
	assert.equal((await s.read(id, 0, 3, fresh.rev)).toString(), "rrr");
	await rm(path);
	await assert.rejects(s.read(id, 0, 3, fresh.rev), /^Error: gone$/);
});

test("tool_files file_read compares fstat after the positional chunk read", async t => {
	const cwd = await scratch(t), path = join(cwd, "changing");
	const s = setup({ cwd });
	await writeFile(path, "old bytes");
	s.batch([{ name: "write", path }]).append();
	const { id } = blocksIn(s.snap())[0].file, meta = await s.stat(id);
	const probe = await open(path, "r");
	const proto = Object.getPrototypeOf(probe), read = proto.read;
	await probe.close();
	let reads = 0;
	t.mock.method(proto, "read", async function (this: unknown, ...args: unknown[]) {
		const chunk = await Reflect.apply(read, this, args);
		reads++;
		await writeFile(path, "new bytes");
		await utimes(path, 2, 2);
		return chunk;
	});
	await assert.rejects(s.read(id, 0, meta.size, meta.rev), /^Error: changed$/);
	assert.equal(reads, 1, "a valid revision at open was changed during the read");
});
