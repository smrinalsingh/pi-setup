import assert from "node:assert/strict";
import test from "node:test";
import { readClipboard } from "../../lib/image-paste/clipboard.ts";
import { MAX_IMAGE_BYTES } from "../../lib/image-paste/load.ts";
import { solidPng } from "./fixtures.ts";

type Dependencies = NonNullable<Parameters<typeof readClipboard>[1]>;
const signal = () => new AbortController().signal;
const png = solidPng();
function linux(env: NodeJS.ProcessEnv, types: string, output: Buffer = Buffer.alloc(0)) {
	const calls: { file: string; args: string[]; maxBuffer: number }[] = [];
	const deps: Dependencies = { platform: "linux", env, native: () => assert.fail("Linux should not try the native clipboard"),
		async run(file, args, _signal, maxBuffer) {
			calls.push({ file, args, maxBuffer });
			return calls.length === 1 ? Buffer.from(types) : output;
		} };
	return { deps, calls };
}

test("Wayland lists targets then reads only the URI list, even with XWayland and image data", async () => {
	const { deps, calls } = linux({ WAYLAND_DISPLAY: "fake", DISPLAY: ":99" }, "image/png\ntext/plain\ntext/uri-list\n",
		Buffer.from("# comment\r\nfile:///tmp/a.png\r\nfile:///tmp/b.txt\r\nhttps://invalid/image.png\r\n"));
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "files", paths: ["file:///tmp/a.png", "file:///tmp/b.txt", "https://invalid/image.png"] });
	assert.deepEqual(calls.map(({ file, args }) => [file, ...args]), [
		["wl-paste", "--list-types"], ["wl-paste", "--no-newline", "--type", "text/uri-list"],
	]);
	assert.ok(calls[0].maxBuffer < MAX_IMAGE_BYTES);
	assert.equal(calls[1].maxBuffer, MAX_IMAGE_BYTES);
});

test("X11 reads just the chosen image from CLIPBOARD, not PRIMARY", async () => {
	const { deps, calls } = linux({ DISPLAY: ":99" }, "TARGETS\r\nUTF8_STRING\r\nimage/jpeg\r\nimage/png\r\n", png);
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "image", bytes: png });
	assert.deepEqual(calls.map(({ file, args }) => [file, ...args]), [
		["xclip", "-selection", "clipboard", "-o", "-target", "TARGETS"],
		["xclip", "-selection", "clipboard", "-o", "-target", "image/png"],
	]);
});

test("Wayland from XDG_SESSION_TYPE reads literal text", async () => {
	const { deps, calls } = linux({ XDG_SESSION_TYPE: "wayland", DISPLAY: ":99" }, "text/plain;charset=UTF-8\ntext/html\n", Buffer.from("some literal text\n"));
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "text", text: "some literal text\n" });
	assert.deepEqual(calls[1].args, ["--no-newline", "--type", "text/plain;charset=UTF-8"]);
	assert.equal(calls[1].file, "wl-paste");
});

test("X11 can read the legacy STRING text target", async () => {
	const { deps } = linux({ DISPLAY: ":99" }, "STRING\n", Buffer.from("café", "latin1"));
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "text", text: "café" });
});

test("Linux reads no data without a recognized target or a display", async () => {
	const wayland = linux({ WAYLAND_DISPLAY: "fake" }, "text/html\n");
	assert.deepEqual(await readClipboard(signal(), wayland.deps).result, { kind: "empty" });
	assert.equal(wayland.calls.length, 1);
	const headless = linux({}, "image/png\n");
	assert.deepEqual(await readClipboard(signal(), headless.deps).result, { kind: "empty" });
	assert.equal(headless.calls.length, 0);
});

for (const [tool, env] of [["wl-paste", { WAYLAND_DISPLAY: "fake", DISPLAY: ":99" }], ["xclip", { DISPLAY: ":99" }]] as const) {
	test(`${tool} missing is reported without switching backend`, async () => {
		const { deps } = linux(env, "");
		let reads = 0;
		deps.run = async file => { assert.equal(file, tool); reads++; throw Object.assign(new Error(), { code: "ENOENT" }); };
		assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "missing", tool });
		assert.equal(reads, 1);
	});
}

test("the Linux deadline also applies during transfer and aborts the command", async () => {
	const { deps } = linux({ WAYLAND_DISPLAY: "fake" }, "");
	deps.timeoutMs = 20;
	const signals: AbortSignal[] = [];
	deps.run = async (_tool, _args, argvSignal) => {
		signals.push(argvSignal);
		return signals.length === 1 ? Buffer.from("image/png\n") : new Promise(() => {});
	};
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "timeout" });
	assert.equal(signals.length, 2);
	assert.equal(signals[0], signals[1]);
	assert.equal(signals[1].aborted, true);
});

test("a failed or oversized Linux transfer does not fall back to a second target", async () => {
	const { deps } = linux({ WAYLAND_DISPLAY: "fake" }, "");
	let reads = 0;
	deps.run = async () => {
		if (++reads === 1) return Buffer.from("image/png\ntext/plain\n");
		throw Object.assign(new Error(), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
	};
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "too-large" });
	assert.equal(reads, 2);
});

for (const [kind, callsExpected, result] of [
	["files", ["files"], { kind: "files", paths: ["/tmp/first.png", "/tmp/notes.txt"] }],
	["image", ["files", "image"], { kind: "image", bytes: png }],
	["text", ["files", "image", "text"], { kind: "text", text: "hello" }],
	["empty", ["files", "image", "text"], { kind: "empty" }],
] as const) {
	test(`native clipboard: ${kind} in files → image → text order`, async () => {
		const calls: string[] = [];
		const deps: Dependencies = { platform: "darwin", env: {}, run: async () => assert.fail("no shell commands"),
			native: () => ({
				async getFilePaths() { calls.push("files"); return kind === "files" ? ["/tmp/first.png", "/tmp/notes.txt"] : null; },
				async getImage() { calls.push("image"); return kind === "image" ? png : null; },
				async getText() { calls.push("text"); return kind === "text" ? "hello" : null; },
			}) };
		assert.deepEqual(await readClipboard(signal(), deps).result, result);
		assert.deepEqual(calls, callsExpected);
	});
}

test("Windows without its native helper tries nothing else", async () => {
	const deps: Dependencies = { platform: "win32", env: {}, run: async () => assert.fail("no shell commands"), native: () => undefined };
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "unreadable" });
});

test("a stalled Windows native image read times out and must not start a late text read", async () => {
	const { promise, resolve } = Promise.withResolvers<null>();
	let textReads = 0;
	const deps: Dependencies = { platform: "win32", env: {}, run: async () => assert.fail("no shell commands"), timeoutMs: 20,
		native: () => ({ getImage: () => promise, async getText() { textReads++; return "late"; } }) };
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "timeout" });
	resolve(null);
	await promise;
	assert.equal(textReads, 0);
});

test("session cancellation resolves a pending read and aborts the runner", async () => {
	const abort = new AbortController();
	const { deps } = linux({ WAYLAND_DISPLAY: "fake" }, "");
	let runnerSignal: AbortSignal | undefined;
	deps.run = (_tool, _args, captured) => { runnerSignal = captured; return new Promise(() => {}); };
	const { result } = readClipboard(abort.signal, deps);
	abort.abort();
	assert.deepEqual(await result, { kind: "empty" });
	assert.equal(runnerSignal?.aborted, true);
});

test("a file list cannot exceed eight paths", async () => {
	const { deps } = linux({ DISPLAY: ":99" }, "text/uri-list\n", Buffer.from(Array.from({ length: 9 }, (_, i) => `file:///tmp/${i}.png`).join("\n")));
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "too-many-files" });
});

test("an image read rejection still tries native text once within the same deadline", async () => {
	const calls: string[] = [];
	const deps: Dependencies = { platform: "win32", env: {}, run: async () => assert.fail("no shell commands"), native: () => ({
		async getImage() { calls.push("image"); throw new Error("unavailable"); },
		async getText() { calls.push("text"); return "literal text"; },
	}) };
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "text", text: "literal text" });
	assert.deepEqual(calls, ["image", "text"]);
});

test("macOS native read rejection without usable fallback is not an empty clipboard", async () => {
	const deps: Dependencies = { platform: "darwin", env: {}, run: async () => assert.fail("no shell commands"), native: () => ({
		async getImage() { throw new Error("busy"); },
		async getText() { return null; },
	}) };
	assert.deepEqual(await readClipboard(signal(), deps).result, { kind: "unreadable" });
});
