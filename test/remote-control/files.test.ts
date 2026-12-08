import assert from "node:assert/strict";
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { detectFileType, FILE_MAX, fileName, fileResultRow, fileSizeLabel, imageDimensions, READ_MAX, readFileChunk, saveFile, sentFile, sentFileText, STORE_AGE, STORE_MAX } from "../../lib/remote-control/files.ts";
import { Transcript } from "../../lib/remote-control/transcript.ts";

const id = (n: number) => `f${n.toString(16).padStart(32, "0")}`;
const bytes = (s: string) => Buffer.from(s, "latin1");
const riff = (kind: string) => `RIFF\0\0\0\0${kind}`;
for (const [magic, type, ext] of [
	["\x89PNG\r\n\x1a\n", "image/png"], ["\xff\xd8\xff", "image/jpeg"], ["GIF87a", "image/gif"], ["GIF89a", "image/gif"],
	[riff("WEBP"), "image/webp"], ["%PDF-1.4", "application/pdf"],
	["ID3", "audio/mpeg"], ["\xff\xfb\x90\x00", "audio/mpeg"], ["\xff\xf1\x5c", "audio/aac"], ["fLaC", "audio/flac"],
	[riff("WAVE"), "audio/wav"], ["OggS\x00OpusHead", "audio/ogg"], ["OggS\x00theora", "video/ogg"],
	["\0\0\0\x18ftypM4A ", "audio/mp4"], ["\0\0\0\x20ftypisom", "video/mp4"], ["\0\0\0\x20ftypqt  ", "video/quicktime"],
	[riff("AVI "), "video/x-msvideo"], ["\x1a\x45\xdf\xa3\x42\x82\x84webm", "video/webm"], ["\x1a\x45\xdf\xa3\x42\x82\x84webm", "audio/webm", "weba"],
]) test(`detectFileType: ${type} by magic (${Buffer.from(magic, "latin1").toString("hex")})`, () => {
	assert.equal(detectFileType(bytes(magic), `contradiction.${ext ?? "html"}`), type);
});

test("detectFileType: BMP needs a plausible file and DIB header and does not override a text extension", () => {
	const bmp = Buffer.alloc(58); // 1x1, 24-bit BITMAPINFOHEADER, one padded pixel row
	bmp.write("BM"); bmp.writeUInt32LE(58, 2); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14);
	bmp.writeInt32LE(1, 18); bmp.writeInt32LE(1, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
	assert.equal(detectFileType(bmp, "image.bin"), "image/bmp");
	assert.equal(detectFileType(bmp.subarray(0, 54), "image.bin", bmp.length), "image/bmp");
	assert.equal(detectFileType(Buffer.from("BMI,date\n21.3,2026-01-01\n"), "measurements.csv"), "text/csv");
	for (const [ext, type] of [["csv", "text/csv"], ["json", "application/json"], ["yml", "application/yaml"], ["xml", "application/xml"]])
		assert.equal(detectFileType(bmp, `text.${ext}`), type);
	assert.equal(detectFileType(bytes("BM"), "unknown"), "text/plain");
	for (const [offset, value] of [[2, 20], [2, 999], [14, 99]]) {
		const bad = Buffer.from(bmp); bad.writeUInt32LE(value, offset);
		assert.equal(detectFileType(bad, "x.bin"), "application/octet-stream");
	}
});

test("detectFileType: extension fallback (case-insensitive) for each known extension", () => {
	for (const [suffixes, type] of [
		["png", "image/png"], ["jpg jpeg", "image/jpeg"], ["gif", "image/gif"], ["webp", "image/webp"], ["bmp", "image/bmp"], ["svg", "image/svg+xml"],
		["pdf", "application/pdf"], ["mp3", "audio/mpeg"], ["wav", "audio/wav"], ["flac", "audio/flac"], ["ogg oga opus", "audio/ogg"], ["aac", "audio/aac"],
		["m4a", "audio/mp4"], ["mp4 m4v", "video/mp4"], ["webm", "video/webm"], ["weba", "audio/webm"], ["ogv", "video/ogg"], ["avi", "video/x-msvideo"],
		["mov", "video/quicktime"], ["txt log", "text/plain"], ["md markdown", "text/markdown"], ["csv", "text/csv"], ["html htm", "text/html"], ["css", "text/css"],
		["js mjs", "text/javascript"], ["json", "application/json"], ["xml", "application/xml"],
	]) for (const ext of suffixes.split(" ")) assert.equal(detectFileType(bytes("\xff\x00"), `x.${ext.toUpperCase()}`), type, ext);
	assert.equal(detectFileType(bytes("\xff"), "x.constructor"), "application/octet-stream");
});

test("detectFileType: only valid UTF-8 without NUL through 64 KiB, including code points split at its edge", () => {
	const type = (b: Buffer) => detectFileType(b, "unknown");
	const plain = "text/plain", binary = "application/octet-stream";
	assert.equal(type(Buffer.from("rêport 📝\n")), plain);
	for (const s of ["\xc0\x80", "\xff", "\x00", "\xed\xa0\x80", "\xf0\x9f"]) assert.equal(type(bytes(s)), binary);
	for (const char of ["é", "क", "📝"]) for (let n = 1; n < Buffer.byteLength(char); n++) {
		const prefix = Buffer.alloc(65536 - n, "a"), point = Buffer.from(char);
		assert.equal(type(Buffer.concat([prefix, point, bytes("\0\xff")])), plain);
		assert.equal(type(Buffer.concat([prefix, point.subarray(0, n)])), binary, "truncated at actual EOF");
		assert.equal(type(Buffer.concat([prefix, point.subarray(0, n), bytes("\xff")])), binary);
	}
	assert.equal(type(Buffer.concat([Buffer.alloc(65536, "x"), bytes("\0\xff")])), plain);
});

test("imageDimensions: PNG IHDR, GIF logical screen, JPEG SOF (skip metadata/fill markers); ignore bad or oversized dimensions", () => {
	const png = Buffer.concat([bytes("\x89PNG\r\n\x1a\n\0\0\0\rIHDR"), Buffer.alloc(8)]);
	png.writeUInt32BE(63456, 16); png.writeUInt32BE(12345, 20);
	assert.deepEqual(imageDimensions(png, "image/png"), { width: 63456, height: 12345 });
	png.writeUInt32BE(65536, 16);
	assert.deepEqual(imageDimensions(png, "image/png"), {});
	assert.deepEqual(imageDimensions(bytes("GIF89a\x38\x01\xff\xff"), "image/gif"), { width: 312, height: 65535 });
	assert.deepEqual(imageDimensions(bytes("GIF89a\x38\x01\0\0"), "image/gif"), {});
	for (const sof of ["\xc0", "\xc2"]) {
		const jpeg = bytes(`\xff\xd8\xff\xe1\x00\x04ab\xff\xff${sof}\x00\x0b\x08\x01\x23\x04\x56\x01\x01\x11\x00`);
		assert.deepEqual(imageDimensions(jpeg, "image/jpeg"), { width: 0x456, height: 0x123 });
		assert.deepEqual(imageDimensions(jpeg.subarray(0, 15), "image/jpeg"), {});
	}
	for (const bad of ["\xff\xd8\xff\xe1\0\0", "\xff\xd8\xff\xe1\xff\xff", "\xff\xd8\xff\xda\xff\xc0", "\xff\xd8\xff\xff"]) assert.deepEqual(imageDimensions(bytes(bad), "image/jpeg"), {});
	for (const type of ["image/png", "image/gif", "image/jpeg", "image/webp", "image/svg+xml"]) assert.deepEqual(imageDimensions(Buffer.alloc(48), type), {});
});

test("imageDimensions: all three WebP headers, no guessing on short or invalid headers", () => {
	for (const codec of ["VP8 ", "VP8L", "VP8X"]) {
		const b = Buffer.concat([bytes(riff("WEBP") + codec), Buffer.alloc(16)]);
		b.writeUInt32LE(12, 16);
		if (codec === "VP8X") { b.writeUIntLE(639, 24, 3); b.writeUIntLE(479, 27, 3); }
		else if (codec === "VP8L") { b[20] = 0x2f; b.writeUInt32LE(639 | (479 << 14), 21); }
		else { b.write("\x9d\x01\x2a", 23, "latin1"); b.writeUInt16LE(640 | 0x4000, 26); b.writeUInt16LE(480, 28); }
		assert.deepEqual(imageDimensions(b, "image/webp"), { width: 640, height: 480 });
		assert.deepEqual(imageDimensions(b.subarray(0, 24), "image/webp"), {});
	}
});

const file = { id: id(9), name: "a", size: 345, type: "text/plain" };
test("names, sizes and one-line results", () => {
	assert.equal(fileName("a\\b\x1b\u0085\u2028\n📝.pdf"), "a_b____📝.pdf");
	assert.equal(fileName(""), "file");
	assert.equal(fileName("📝".repeat(256)), "📝".repeat(255));
	assert.equal(fileSizeLabel(1023), "1023 B"); assert.equal(fileSizeLabel(348160), "340 KB"); assert.equal(fileSizeLabel(1572864), "1.5 MB");
	assert.equal(sentFileText(file, true), "Sent a (345 B) to the user.");
	assert.equal(sentFileText(file, false), "Saved a (345 B); the user will see it when this session is attached to Pi Remote.");
});

test("sentFile: only successful send_file results with valid metadata; no arbitrary details or fields", () => {
	const result = (f: object) => ({ details: { file: f, private: "other" } });
	const valid = { ...file, caption: "📝".repeat(500), width: 1, height: 65535 };
	assert.deepEqual(sentFile("send_file", result({ ...valid, path: "secret" })), valid);
	for (const fields of [{ id: id(1) + "\n" }, { id: "../x" }, { name: "" }, { name: "a".repeat(256) }, { caption: "a".repeat(501) }, { caption: 4 }, { width: 0 }, { height: 65536 }, { width: 1.5 }, { size: 0 }, { size: FILE_MAX + 1 }, { size: "1" }, { type: "" }])
		assert.equal(sentFile("send_file", result({ ...file, ...fields })), undefined);
	assert.equal(sentFile("send_file", { ...result(valid), isError: true }), undefined);
	assert.equal(sentFile("bash", result(valid)), undefined);
});

test("fileResultRow: validate historic metadata and path before formatting, with a plain one-line fallback", () => {
	const result = { details: { file }, content: [{ type: "text", text: "ordinary\nresult" }] };
	assert.equal(fileResultRow(result, "a\nb", false), "sent file: a b (345 B)");
	assert.equal(fileResultRow({ ...result, details: { file: {} } }, "a", false), "ordinary result");
	for (const path of [undefined, null, 3]) assert.equal(fileResultRow(result, path, false), "ordinary result");
	assert.equal(fileResultRow(result, "a", true), "ordinary result");
});

async function sandbox(t: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "pi-files-test-")), agent = join(root, "agent"), cwd = join(root, "work"), store = join(agent, "remote-control-files");
	await mkdir(agent); await mkdir(cwd);
	t.after(() => rm(root, { force: true, recursive: true }));
	return { root, agent, cwd, store, send: (path: string, caption?: string) => saveFile(agent, cwd, path, caption) };
}

test("saveFile: copy, private modes (including pre-existing directory), correct metadata from copied bytes, unique ids", async t => {
	const { agent, cwd, store, send } = await sandbox(t);
	await mkdir(store); await chmod(store, 0o755);
	const src = join(cwd, "screen.PNG"), data = bytes("GIF89a\x0a\x00\x05\x00");
	await writeFile(src, data);
	const f = await send(src, "cap"), other = await send("screen.PNG");
	assert.match(f.id, /^f[0-9a-f]{32}$/); assert.notEqual(other.id, f.id);
	assert.deepEqual(f, { id: f.id, name: "screen.PNG", type: "image/gif", width: 10, height: 5, size: data.length, caption: "cap" });
	assert.ok(!("caption" in other));
	assert.equal((await stat(store)).mode & 0o777, 0o700);
	assert.equal((await stat(join(store, f.id))).mode & 0o777, 0o600);
	await writeFile(src, "changed"); await rm(src);
	assert.deepEqual(await readFile(join(store, f.id)), data);
	assert.equal(store, join(agent, "remote-control-files")); assert.deepEqual((await readdir(store)).sort(), [f.id, other.id].sort());
});

test("saveFile: missing path, empty, directory, device, over 32 MiB, caption and cancellation; accepts exactly 32 MiB", async t => {
	const { cwd, agent, store, send } = await sandbox(t), path = join(cwd, "file");
	await assert.rejects(send(""), /path/); await assert.rejects(send("missing"), /not found/); await assert.rejects(send(cwd), /regular file/);
	await assert.rejects(send("/dev/null"), /regular file/); await writeFile(path, Buffer.alloc(0)); await assert.rejects(send(path), /empty/);
	await truncate(path, FILE_MAX + 1); await assert.rejects(send(path), /compress or split/);
	await assert.rejects(send(path, "📝".repeat(501)), /500/);
	await truncate(path, FILE_MAX);
	await assert.rejects(saveFile(agent, cwd, path, undefined, AbortSignal.abort()), /abort/i);
	assert.deepEqual(await readdir(store), []);
	const f = await send(path, "📝".repeat(500));
	assert.equal(f.size, FILE_MAX); assert.equal((await stat(join(store, f.id))).size, FILE_MAX);
});

const old = (ms: number) => new Date(Date.now() - ms);
test("prune: expired copies and abandoned temp names removed on send; keep unrelated entries and never follow a link", async t => {
	const { cwd, store, send } = await sandbox(t);
	const path = join(cwd, "source"); await writeFile(path, "hello");
	const f = await send(path), stale = join(store, `.${id(42)}.123.tmp`), outside = join(cwd, "outside");
	await writeFile(stale, "old temp"); await writeFile(outside, "keep");
	await writeFile(join(store, "unrelated"), "keep"); await symlink(outside, join(store, id(2)));
	for (const p of [join(store, f.id), stale, outside]) await utimes(p, old(STORE_AGE + 10000), old(STORE_AGE + 10000));
	const keep = await send(path);
	assert.deepEqual((await readdir(store)).sort(), ["unrelated", id(2), keep.id].sort()); assert.equal(await readFile(outside, "utf8"), "keep");
});

test("prune: 512 MiB limit across parallel sends; a read refreshes use, oldest go first", async t => {
	const { cwd, store, agent, send } = await sandbox(t);
	await mkdir(store); const count = STORE_MAX / FILE_MAX;
	for (let i = 0; i < count; i++) {
		const p = join(store, id(i)); await writeFile(p, "Z"); await truncate(p, FILE_MAX);
		await utimes(p, old((count - i) * 1000), old((count - i) * 1000));
	}
	await readFileChunk(agent, new Map([[id(0), FILE_MAX]]), { file: id(0), offset: 0, length: 1 });
	await writeFile(join(cwd, "one"), "X"); await truncate(join(cwd, "one"), FILE_MAX);
	const sent = await Promise.all([send("one"), send("one")]);
	const names = await readdir(store);
	assert.ok(names.includes(id(0))); assert.ok(!names.includes(id(1))); assert.ok(!names.includes(id(2)));
	assert.deepEqual(names.sort(), [...Array.from({ length: count }, (_, i) => id(i)).filter(n => n !== id(1) && n !== id(2)), ...sent.map(f => f.id)].sort());
});

for (const rejection of ["reservation pressure", "already cancelled", "cancelled during copy"]) {
	test(`saveFile: ${rejection} leaves the entire committed manifest and no reservation of its own`, async t => {
		const { cwd, agent, store } = await sandbox(t);
		await mkdir(store);
		for (let i = 0; i < STORE_MAX / FILE_MAX; i++) {
			const copy = join(store, id(i));
			await writeFile(copy, String(i)); await truncate(copy, FILE_MAX);
			if (rejection === "reservation pressure") await writeFile(join(store, `.${id(i + 100)}.${FILE_MAX}.tmp`), "");
		}
		const before = (await readdir(store)).sort(), path = join(cwd, "new"), ctl = new AbortController();
		await writeFile(path, "x");
		const fd = await open(path), proto = Object.getPrototypeOf(fd); await fd.close();
		if (rejection === "already cancelled") ctl.abort();
		if (rejection === "reservation pressure") t.mock.method(proto, "read", () => assert.fail("copied before admission"));
		if (rejection === "cancelled during copy") {
			const write = proto.writeFile;
			t.mock.method(proto, "writeFile", async function(this: typeof fd, chunk: Buffer) {
				await write.call(this, chunk); ctl.abort();
			});
		}
		await assert.rejects(saveFile(agent, cwd, path, undefined, ctl.signal), rejection === "reservation pressure" ? /store is busy/i : /abort/i);
		assert.deepEqual((await readdir(store)).sort(), before);
	});
}

test("readFileChunk: exact concurrent reads, bounds, unknown/other session id and arbitrary path refused", async t => {
	const { agent, cwd, send } = await sandbox(t);
	const data = Buffer.alloc(READ_MAX + 2); for (let i = 0; i < data.length; i++) data[i] = i % 251;
	await writeFile(join(cwd, "x"), data); const f = await send("x"), other = await send("x");
	const allowed = new Map([[f.id, f.size]]), cmd = { file: f.id, length: 1, offset: 0 };
	for (const [offset, length] of [[0, 1], [1, READ_MAX], [READ_MAX + 1, 1], [READ_MAX - 1, 3]]) {
		assert.deepEqual(await readFileChunk(agent, allowed, { ...cmd, offset, length }), { b64: data.subarray(offset, offset + length).toString("base64") });
	}
	for (const fields of [{ file: other.id }, { file: id(2) }, { file: "../../x" }, { file: 7 }, { length: 0 }, { length: -1 }, { length: Math.PI }, { length: READ_MAX + 1 }, { length: "1" }, { offset: -1 }, { offset: Infinity }, { offset: 1.5 }, { offset: f.size }, { offset: f.size - 1, length: 2 }])
		await assert.rejects(readFileChunk(agent, allowed, { ...cmd, ...fields }), /^Error: bad_request$/);
	await assert.rejects(readFileChunk(agent, undefined, cmd), /^Error: bad_request$/);
});

test("readFileChunk: pruned, linked (including root/hard link), non-regular or resized copies are gone; send refuses linked store", async t => {
	const { cwd, agent, store, send } = await sandbox(t), src = join(cwd, "src"); await writeFile(src, "12345");
	const f = await send(src), p = join(store, f.id);
	const read = () => readFileChunk(agent, new Map([[f.id, f.size]]), { file: f.id, offset: 0, length: 1 });
	await truncate(p, 4); await assert.rejects(read(), /^Error: gone$/);
	await rm(p); await assert.rejects(read(), /^Error: gone$/);
	await symlink(src, p); await assert.rejects(read(), /^Error: gone$/); await rm(p);
	await link(src, p); await assert.rejects(read(), /^Error: gone$/); await rm(p);
	await mkdir(p); await assert.rejects(read(), /^Error: gone$/); await rm(p, { recursive: true });
	await writeFile(p, "12345"); const moved = join(cwd, "outside"); await rename(store, moved); await symlink(moved, store);
	await assert.rejects(read(), /^Error: gone$/); await assert.rejects(send(src)); assert.deepEqual(await readdir(moved), [f.id]);
});

const branch = (name = "send_file", f = file, isError = false, path = "a") => [
	{ type: "message", id: "a", message: { role: "assistant", content: [{ type: "toolCall", id: "call", name, arguments: { path } }] } },
	{ type: "message", id: "r", message: { role: "toolResult", toolCallId: "call", toolName: name, isError, details: { file: f }, content: [] } },
];
test("fileName and historic snapshot: remove format characters, replace unsafe code points, preserve call arguments", async t => {
	const { cwd, send } = await sandbox(t);
	const name = "draft-👩‍💻.pdf", path = `notes/${name}`;
	await mkdir(join(cwd, "notes")); await writeFile(join(cwd, path), "draft");
	assert.equal((await send(path)).name, "draft-👩💻.pdf");
	assert.equal(fileName("a/b\\c\u0000d\uDFFF\u202E"), "a_b_c_d_");
	assert.equal(fileName("\u200D"), "file");
	assert.equal(fileName("\uD800\u200D\uDC00"), "__");
	const entries = branch("send_file", { ...file, name }, false, path);
	const transcript = new Transcript({ attached: () => true, streaming: () => false, send: () => true });
	transcript.negotiateFiles(["files"]);
	const block = (transcript.snapshot(entries).items[0].blocks as any[])[0];
	assert.deepEqual(block.file, { ...file, name: "draft-👩💻.pdf" }); assert.equal(block.args.path, path);
	for (const [stored, normalized] of [["../x", ".._x"], ["a\rb", "a_b"], ["\u200D", "file"], ["\uD800", "_"]])
		assert.equal(sentFile("send_file", { details: { file: { ...file, name: stored } } })?.name, normalized);
});

test("Transcript: authorize only sent snapshot blocks after both fits and successful live sends", () => {
	let deliver = true; const ops: any[] = [];
	const t = new Transcript({ attached: () => true, streaming: () => false, send: op => { if (deliver) ops.push(op); return deliver; } });
	t.negotiateFiles(["files"]);
	const old = branch(), keep = branch("send_file", { ...file, id: id(10) });
	const user = (i: number, content: string) => ({ type: "message", id: `u${i}`, message: { role: "user", content } });
	const truncated = [...old, ...Array.from({ length: 400 }, (_, i) => user(i, "u")), ...keep];
	t.snapshot(truncated); assert.equal(t.announcedFiles?.size, 0, "projection alone authorizes nothing");
	for (const entries of [truncated, [...old, user(0, "a".repeat(7 * 1024 * 1024)), ...keep]]) {
		t.sendSnapshot(entries);
		const cards = ops.at(-1).items.flatMap((i: any) => i.blocks ?? []).flatMap((b: any) => b.file ? [[b.file.id, b.file.size]] : []);
		assert.deepEqual(cards, [[id(10), file.size]]); assert.deepEqual([...t.announcedFiles!], cards);
	}
	deliver = false;
	t.sendSnapshot(old); assert.deepEqual([...t.announcedFiles!], [[id(10), file.size]], "failed replacement did not reach the hub");
	t.branchChanged();
	t.sendSnapshot(old); t.toolEnd("call", old[1].message, false, 1, "send_file");
	assert.equal(t.announcedFiles?.size, 0);
	deliver = true; t.toolEnd("call", old[1].message, false, 1, "send_file");
	assert.deepEqual([...t.announcedFiles!], [[file.id, file.size]]);
	t.stop(); assert.equal(t.announcedFiles, undefined);
});

test("Transcript: only negotiated, successful send_file cards live and on snapshots, including renegotiation before settle", () => {
	const ops: any[] = [];
	const t = new Transcript({ attached: () => true, streaming: () => true, send: op => { ops.push(op); return true; } });
	const result = branch()[1].message;
	const snap = (entries = branch()) => { t.sendSnapshot(entries); return ops.at(-1).items[0]?.blocks[0]; };
	for (const features of [["shells"], ["files"], [], ["files"]]) {
		t.negotiateFiles(features);
		const expected = features.includes("files") ? file : undefined;
		t.toolStart("call"); t.toolUpdate("call", result, "send_file");
		assert.ok(!ops.at(-1).file);
		t.toolEnd("call", result, false, 4, "send_file");
		assert.deepEqual(ops.at(-1).file, expected);
		assert.deepEqual(snap(branch().slice(0, 1)).file, expected, "in flight: result not yet appended");
		t.settled(); assert.deepEqual(snap().file, expected); assert.equal(t.announcedFiles?.get(file.id), expected?.size);
		t.toolEnd("err", result, true, 4, "send_file"); assert.ok(!ops.at(-1).file);
		t.toolEnd("other", result, false, 4, "bash"); assert.ok(!ops.at(-1).file);
		assert.ok(!snap(branch("send_file", file, true)).file); assert.ok(!snap(branch("bash")).file);
		assert.ok(!t.announcedFiles?.size);
	}
});

test("Transcript: file_read still uses the private store for announced send_file ids", async t => {
	const { agent, cwd, send } = await sandbox(t);
	await writeFile(join(cwd, "file"), "abcdef");
	const f = await send("file");
	const transcript = new Transcript({ attached: () => true, streaming: () => false, send: () => true });
	transcript.negotiateFiles(["files", "user_files"]);
	transcript.sendSnapshot(branch("send_file", f));
	const cmd = { file: f.id, offset: 2, length: 3 };
	const read = async () => transcript.readFileChunk(cmd, () => agent);
	assert.deepEqual(await read(), { b64: "Y2Rl" });
	transcript.branchChanged();
	await assert.rejects(read(), /^Error: bad_request$/);
});

test("Transcript: branch replacement revokes omitted ids; resume/fork rebuild from successful matched call and result only", () => {
	const make = () => { const t = new Transcript({ attached: () => true, streaming: () => false, send: () => true }); t.negotiateFiles(["files"]); return t; };
	const t = make(); t.sendSnapshot(branch()); assert.equal(t.announcedFiles?.get(file.id), file.size);
	const fork = make(); fork.sendSnapshot(branch()); assert.equal(fork.announcedFiles?.get(file.id), file.size);
	for (const entries of [branch().slice(0, 1), branch().slice(1), [branch("bash")[0], branch()[1]], [branch()[0], branch("bash")[1]], []]) {
		t.sendSnapshot(entries); assert.ok(!t.announcedFiles?.has(file.id));
	}
	assert.ok(fork.announcedFiles?.has(file.id));
});
