import { createEventBus, type ExtensionAPI, type ExtensionContext, type InputEvent } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import imagePaste, { bindImagePaste } from "../../extensions/image-paste.ts";
import { readClipboard, type ClipboardRead, type ClipboardResult } from "../../lib/image-paste/clipboard.ts";
import { loadImageBytes } from "../../lib/image-paste/load.ts";
import { CaptureQueue } from "../../lib/image-paste/queue.ts";
import { ImageRegistry } from "../../lib/image-paste/registry.ts";
import { solidPng } from "./fixtures.ts";

type Dependencies = Parameters<typeof bindImagePaste>[1];
type Overrides = Partial<Omit<Dependencies, "readClipboard">> & {
	readClipboard?: (signal: AbortSignal) => ClipboardRead | Promise<ClipboardResult>;
};
type TerminalListener = Parameters<ExtensionContext["ui"]["onTerminalInput"]>[0];
const bracket = (text = "") => `\x1b[200~${text}\x1b[201~`;
const red = { data: "cmVk", mimeType: "image/png" };
const blue = { data: "Ymx1ZQ==", mimeType: "image/png" };
const block = (image: typeof red) => ({ type: "image", ...image });
const capture = "image-paste:capture";

function harness(overrides: Overrides = {}, mode = "tui", history: unknown[] = [], bind = bindImagePaste) {
	const events = createEventBus();
	const handlers = new Map<string, Set<(event: unknown, ctx: unknown) => unknown>>();
	const terminal = new Set<TerminalListener>();
	const states = { draft: "", model: ["image", "text"], blockImages: false, clipboardReads: 0 };
	const notices: string[] = [], pasted: string[] = [], loaded: string[] = [];
	const pi = { events, getSettings: () => ({ images: { blockImages: states.blockImages } }),
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const set = handlers.get(name) ?? new Set();
			handlers.set(name, set);
			set.add(handler);
			return () => set.delete(handler);
		} };
	const ctx = { mode, cwd: overrides.windows ? "C:\\work" : "/work", sessionManager: { getEntries: () => history },
		get model() { return { input: states.model }; }, ui: {
		onTerminalInput(listener: TerminalListener) { terminal.add(listener); return () => terminal.delete(listener); },
		pasteToEditor(text: string) { pasted.push(text); states.draft += text; },
		setEditorText(text: string) { states.draft = text; },
		getEditorText: () => states.draft,
		notify(message: string) { notices.push(message); },
	} };
	bind(pi as unknown as ExtensionAPI, {
		windows: false, child: false, home: () => "/home/pi", state: { images: new ImageRegistry(), queue: new CaptureQueue() },
		async loadFile(path) {
			loaded.push(path);
			if (path.endsWith("large.png")) return { kind: "too-large" };
			if (["fake.png", "missing.png", "directory.png"].some(name => path.endsWith(name))) return { kind: "invalid" };
			return { kind: "image", image: path.endsWith("blue.png") ? blue : red };
		},
		async loadBytes() { return { kind: "image", image: red }; },
		...overrides,
		readClipboard(signal) {
			states.clipboardReads++;
			const read = overrides.readClipboard?.(signal) ?? Promise.resolve({ kind: "empty" as const });
			if ("result" in read) return read;
			return { result: read, finished: read.then(() => {}, () => {}) };
		},
	});
	const emit = (name: string, data: unknown = {}) => [...(handlers.get(name) ?? [])].map(handler => handler(data, ctx));
	const input = (text: string, source: InputEvent["source"] = "interactive", streamingBehavior?: InputEvent["streamingBehavior"], images?: InputEvent["images"]) =>
		emit("input", { type: "input", text, source, streamingBehavior, images })[0];
	const feed = (text: string) => [...terminal][0]?.(text);
	return { events, handlers, terminal, states, notices, pasted, loaded, emit, input, feed };
}

for (const mode of ["rpc", "print", "json"] as const) {
	test(`does not bind terminal, capture, or input handlers in ${mode} mode`, () => {
		const app = harness({}, mode);
		app.emit("session_start");
		const request = { handled: false };
		app.events.emit(capture, request);
		assert.equal(app.terminal.size, 0);
		assert.equal(app.handlers.get("input")?.size ?? 0, 0);
		assert.equal(request.handled, false);
	});
}

test("registers nothing in a subagent child", () => {
	const app = harness({ child: true });
	assert.equal(app.handlers.size, 0);
	assert.equal(app.terminal.size, 0);
});

test("a local bracketed path is consumed synchronously, then yields a marker at the live cursor", async () => {
	const app = harness();
	app.emit("session_start");
	app.states.draft = "draft ";
	assert.deepEqual(app.feed(bracket("./red.png")), { consume: true });
	assert.deepEqual(app.loaded, []);
	app.states.draft += "new keystrokes ";
	await tick();
	assert.deepEqual(app.loaded, ["/work/red.png"]);
	assert.equal(app.states.draft, "draft new keystrokes [Image 1]");
});

test("ordinary input and ambiguous pastes never reach the filesystem", () => {
	const app = harness();
	app.emit("session_start");
	for (const data of ["a", "\x1b", "'/work/a.png'", bracket("a sentence a.png"), bracket("file://server/a.png"),
		bracket("a.png\na.txt"), bracket("x".repeat(40_000) + ".png"), bracket(" ")]) assert.equal(app.feed(data), undefined);
	assert.deepEqual(app.loaded, []);
	assert.deepEqual(app.pasted, []);
});

test("a directory, missing file, or oversized path paste is restored unchanged after async validation", async () => {
	const app = harness();
	app.emit("session_start");
	const paths = ["directory.png", "  'missing.png'  ", '"./large.png"\r\n'];
	for (const text of paths) assert.deepEqual(app.feed(bracket(text)), { consume: true });
	assert.deepEqual(app.loaded, []);
	await tick();
	assert.deepEqual(app.loaded, ["/work/directory.png", "/work/missing.png", "/work/large.png"]);
	assert.deepEqual(app.pasted, paths);
	assert.deepEqual(app.notices, ["That file is larger than 20 MB."]);
});

test("a whole path paste is restored as text if any selected file is not an image", async () => {
	const app = harness();
	app.emit("session_start");
	const text = "red.png\nfake.png";
	assert.deepEqual(app.feed(bracket(text)), { consume: true });
	await tick();
	assert.deepEqual(app.pasted, [text]);
	assert.equal(app.input("[Image 1]"), undefined);
});

test("an empty bracketed paste reads the clipboard once", async () => {
	const app = harness({ readClipboard: async () => ({ kind: "image", bytes: solidPng() }) });
	app.emit("session_start");
	assert.deepEqual(app.feed(bracket()), { consume: true });
	assert.equal(app.states.clipboardReads, 0);
	await tick();
	assert.equal(app.states.clipboardReads, 1);
	assert.deepEqual(app.pasted, ["[Image 1]"]);
});

test("the pi event bus sets handled synchronously and capture runs asynchronously", async () => {
	const app = harness({ readClipboard: async () => ({ kind: "text", text: "pasted via editor" }) });
	app.emit("session_start");
	const request = { handled: false };
	app.events.emit(capture, request);
	assert.equal(request.handled, true);
	assert.equal(app.states.clipboardReads, 0);
	app.events.emit(capture, request);
	await tick();
	assert.equal(app.states.clipboardReads, 1);
	assert.deepEqual(app.pasted, ["pasted via editor"]);
});

test("clipboard text paths capture images, but ordinary text goes through pasteToEditor", async () => {
	let text = "red.png\nblue.png";
	const app = harness({ readClipboard: async () => ({ kind: "text", text }) });
	app.emit("session_start");
	app.feed(bracket());
	await tick();
	assert.deepEqual(app.pasted, ["[Image 1] [Image 2]"]);
	text = `${"ordinary text".repeat(100)}\x1b[201~\x1b[200~`;
	app.feed(bracket());
	await tick();
	assert.equal(app.pasted[1], "ordinary text".repeat(100));
});

test("clipboard file lists insert image markers and other paths, never reading remote references", async () => {
	const app = harness({ readClipboard: async () => ({ kind: "files", paths: ["file:///work/red.png", "file://localhost/work/note%20file.txt",
		"file://host/work/blue.png", "https://example.com/other.png", "\x00invalid.png"] }) });
	app.emit("session_start");
	app.feed(bracket());
	await tick();
	assert.deepEqual(app.loaded, ["/work/red.png"]);
	assert.deepEqual(app.pasted, ["[Image 1]", "\n/work/note file.txt\nfile://host/work/blue.png\nhttps://example.com/other.png"]);
});

test("images are attached in marker order once each, preserving prompt text and existing attachments", async () => {
	const app = harness();
	app.emit("session_start");
	app.feed(bracket("red.png\nblue.png"));
	await tick();
	const text = "[Image 2] then [Image 99] then [Image 1] and [Image 2]";
	const existing = { type: "image" as const, data: "ZXhpc3Rpbmc=", mimeType: "image/gif" };
	for (const behavior of [undefined, "steer", "followUp"] as const) {
		assert.deepEqual(app.input(text, "interactive", behavior, [existing]),
			{ action: "transform", text, images: [existing, block(blue), block(red)] });
	}
	assert.deepEqual(app.input("recalled [Image 1]"), { action: "transform", text: "recalled [Image 1]", images: [block(red)] });
	assert.equal(app.input("removed the marker; [Image 999] and [Image 01] are ordinary text"), undefined);
	assert.equal(app.input(text, "rpc", "steer", [existing]), undefined);
	assert.equal(app.input(text, "extension", "followUp", [existing]), undefined);
});

test("evicted markers go out as text with one warning and any still-held images", async () => {
	const app = harness({ state: { images: new ImageRegistry(1), queue: new CaptureQueue() } });
	app.emit("session_start");
	for (const path of ["red.png", "blue.png"]) { app.feed(bracket(path)); await tick(); }
	app.states.draft = "my draft";
	assert.equal(app.input("first [Image 1]", "interactive", "steer"), undefined);
	const text = "second [Image 1] [Image 2]";
	assert.deepEqual(app.input(text, "interactive", "followUp"), { action: "transform", text, images: [block(blue)] });
	assert.equal(app.states.draft, "my draft");
	assert.deepEqual(app.notices, Array(2).fill("Image 1 was no longer held and was not sent."));
});

test("a model that cannot take images, or blockImages, refuses image capture but preserves ordinary text", async () => {
	let text = "ordinary text";
	const app = harness({ readClipboard: async () => ({ kind: "text", text }) });
	app.emit("session_start");
	app.states.model = ["text"];
	app.feed(bracket("red.png"));
	app.feed(bracket());
	await tick();
	assert.deepEqual(app.notices, ["This model does not take images."]);
	assert.deepEqual(app.pasted, ["red.png", "ordinary text"]);
	app.states.model = ["text", "image"];
	app.states.blockImages = true;
	text = '  "./blue.png"\r\n';
	app.feed(bracket());
	await tick();
	assert.deepEqual(app.notices, ["This model does not take images.", "Image reading is disabled."]);
	assert.deepEqual(app.loaded, []);
	assert.deepEqual(app.pasted, ["red.png", "ordinary text", text]);
});

test("a model or settings change after capture does not send the held image", async () => {
	const app = harness();
	app.emit("session_start");
	app.feed(bracket("red.png"));
	await tick();
	app.states.blockImages = true;
	app.states.draft = "";
	assert.equal(app.input("attached [Image 1]"), undefined);
	assert.equal(app.states.draft, "");
	assert.deepEqual(app.notices, ["Image reading is disabled."]);
});

test("an oversized batch remains text and doesn't issue any markers", async () => {
	const huge = { mimeType: "image/png", data: "A".repeat(27 * 1024 * 1024) };
	const app = harness({ loadFile: async () => ({ kind: "image", image: huge }) });
	app.emit("session_start");
	app.feed(bracket("a.png\nb.png\nc.png"));
	await tick();
	assert.deepEqual(app.pasted, ["a.png\nb.png\nc.png"]);
	assert.deepEqual(app.notices, ["Those images are too large to hold together (64 MB)."]);
	assert.equal(app.input("[Image 1]"), undefined);
});

test("empty clipboard uses a short Windows copied-file hint", async () => {
	const app = harness({ windows: true });
	app.emit("session_start");
	app.feed(bracket());
	await tick();
	assert.deepEqual(app.notices, ["No image on the clipboard. For a copied file, paste with Ctrl+V."]);
});

test("native clipboard failure uses the read-error notice rather than the copied-file hint", async () => {
	const app = harness({ windows: true, readClipboard: signal => readClipboard(signal, {
		platform: "win32", env: {}, run: async () => assert.fail("no commands"), native: () => undefined,
	}) });
	app.emit("session_start");
	app.feed(bracket());
	await tick();
	assert.deepEqual(app.notices, ["pi could not read the clipboard."]);
	assert.deepEqual(app.pasted, []);
});

test("session replacement aborts in-flight reads and drops held images but not numbering", async () => {
	const hold = Promise.withResolvers<{ kind: "text"; text: string }>();
	let signal: AbortSignal | undefined;
	const app = harness({ readClipboard: s => { signal = s; return hold.promise; } });
	app.emit("session_start");
	app.feed(bracket("red.png"));
	app.feed(bracket());
	await tick();
	assert.equal(signal?.aborted, false);
	app.emit("session_start", { reason: "new" });
	assert.equal(signal?.aborted, true);
	hold.resolve({ kind: "text", text: "from former session" });
	await tick();
	assert.deepEqual(app.pasted, ["[Image 1]"]);
	assert.equal(app.input("[Image 1]"), undefined);
	app.feed(bracket("blue.png"));
	await tick();
	assert.deepEqual(app.pasted, ["[Image 1]", "[Image 2]"]);
	assert.deepEqual(app.input("[Image 2]"), { action: "transform", text: "[Image 2]", images: [block(blue)] });
});

test("shutdown drops in-flight file results and removes subscriptions", async () => {
	const hold = Promise.withResolvers<{ kind: "image"; image: typeof red }>();
	const app = harness({ loadFile: () => hold.promise });
	app.emit("session_start");
	app.feed(bracket("red.png"));
	await tick();
	app.emit("session_shutdown");
	hold.resolve({ kind: "image", image: red });
	await tick();
	const request = { handled: false };
	app.events.emit(capture, request);
	assert.equal(request.handled, false);
	assert.equal(app.terminal.size, 0);
	assert.equal(app.handlers.get("input")?.size, 0);
	assert.deepEqual(app.pasted, []);
	assert.deepEqual(app.notices, []);
});

test("session_start raises the number above prior session history without attaching different pixels", async () => {
	const app = harness({}, "tui", [{ type: "message", message: { role: "user", content: [{ type: "text", text: "old [Image 1]" }] } }]);
	app.emit("session_start", { reason: "startup" });
	app.feed(bracket("blue.png"));
	await tick();
	assert.deepEqual(app.pasted, ["[Image 2]"]);
	assert.equal(app.input("recalled [Image 1]"), undefined);
	assert.deepEqual(app.input("[Image 2]"), { action: "transform", text: "[Image 2]", images: [block(blue)] });
});

test("input keeps never-issued markers as text and raises the exact number floor for every source", async () => {
	const app = harness();
	app.emit("session_start", { reason: "startup" });
	assert.equal(app.input("manually typed [Image 50]"), undefined);
	assert.equal(app.input("panel text [Image 100]", "extension"), undefined);
	assert.equal(app.input("RPC text [Image 9007199254740999]", "rpc"), undefined);
	app.feed(bracket("red.png"));
	await tick();
	assert.deepEqual(app.pasted, ["[Image 9007199254741000]"]);
	assert.equal(app.input("[Image 50] [Image 100] [Image 9007199254740999]"), undefined);
	assert.deepEqual(app.notices, []);
});

test("session_start keeps held images on fork and reload but drops them on resume without reusing numbers", async () => {
	const app = harness();
	app.emit("session_start", { reason: "startup" });
	app.feed(bracket("red.png"));
	await tick();
	for (const reason of ["fork", "reload"]) {
		app.emit("session_shutdown", { reason });
		app.emit("session_start", { reason });
		assert.deepEqual(app.input("[Image 1]"), { action: "transform", text: "[Image 1]", images: [block(red)] });
	}
	app.emit("session_shutdown", { reason: "resume" });
	app.emit("session_start", { reason: "resume" });
	assert.equal(app.input("[Image 1]"), undefined);
	app.feed(bracket("blue.png"));
	await tick();
	assert.deepEqual(app.pasted, ["[Image 1]", "[Image 2]"]);
});

test("pasted paths, empty frames and the paste key commit in gesture order", async () => {
	const file = Promise.withResolvers<{ kind: "image"; image: typeof red }>();
	const app = harness({ loadFile: () => file.promise, readClipboard: async () => ({ kind: "image", bytes: solidPng() }),
		loadBytes: async () => ({ kind: "image", image: blue }) });
	app.emit("session_start");
	app.feed(bracket("red.png"));
	app.feed(bracket());
	const request = { handled: false };
	app.events.emit(capture, request);
	await tick();
	assert.equal(request.handled, true);
	assert.equal(app.states.clipboardReads, 0);
	assert.deepEqual(app.pasted, []);
	file.resolve({ kind: "image", image: red });
	await tick();
	assert.equal(app.states.clipboardReads, 2);
	assert.equal(app.states.draft, "[Image 1] [Image 2] [Image 3]");
	assert.deepEqual(app.input(app.states.draft), { action: "transform", text: app.states.draft, images: [block(red), block(blue), block(blue)] });
});

test("only four gestures can wait; a fifth waiting path is passed through and a rejected key is claimed", async () => {
	const file = Promise.withResolvers<{ kind: "image"; image: typeof red }>();
	let loads = 0;
	const app = harness({ loadFile: () => { loads++; return file.promise; } });
	app.emit("session_start");
	for (let i = 0; i < 5; i++) assert.deepEqual(app.feed(bracket(`image-${i}.png`)), { consume: true });
	assert.equal(app.feed(bracket("overflow.png")), undefined);
	assert.deepEqual(app.feed(bracket()), { consume: true });
	const request = { handled: false };
	app.events.emit(capture, request);
	assert.equal(request.handled, true);
	assert.deepEqual(app.notices, Array(3).fill("Still reading the last paste."));
	await tick();
	assert.equal(loads, 1);
	file.resolve({ kind: "image", image: red });
	await tick();
	assert.equal(loads, 5);
	assert.equal(app.states.clipboardReads, 0);
});

test("interactive input cancels the active and waiting gestures without inserting into the next draft", async () => {
	const file = Promise.withResolvers<{ kind: "image"; image: typeof red }>();
	const app = harness({ loadFile: () => file.promise });
	app.emit("session_start");
	app.feed(bracket("red.png"));
	app.feed(bracket());
	await tick();
	assert.equal(app.input("message already sent"), undefined);
	app.states.draft = "new draft";
	file.resolve({ kind: "image", image: red });
	await tick();
	assert.equal(app.states.clipboardReads, 0);
	assert.deepEqual(app.pasted, []);
	assert.equal(app.states.draft, "new draft");
	assert.deepEqual(app.notices, ["That paste arrived after the message was sent. Paste it again."]);
});

test("input from RPC or an extension does not cancel an interactive gesture", async () => {
	const file = Promise.withResolvers<{ kind: "image"; image: typeof red }>();
	const app = harness({ loadFile: () => file.promise });
	app.emit("session_start");
	app.feed(bracket("red.png"));
	await tick();
	assert.equal(app.input("[Image 3]", "rpc"), undefined);
	assert.equal(app.input("[Image 3]", "extension"), undefined);
	file.resolve({ kind: "image", image: red });
	await tick();
	assert.deepEqual(app.pasted, ["[Image 4]"]);
	assert.deepEqual(app.notices, []);
});

test("mixed clipboard lists keep collapsed path text separate from visible markers", async () => {
	const paths = ["/work/red.png", `/work/${"x".repeat(1_500)}.txt`, "/work/blue.png"];
	const app = harness({ readClipboard: async () => ({ kind: "files", paths }) });
	app.emit("session_start");
	app.feed(bracket());
	await tick();
	assert.deepEqual(app.pasted, ["[Image 1]", `\n${paths[1]}`, "\n[Image 2]"]);
});

test("Windows drive-letter paths are queued, but UNC, device and remote file URLs are left as text", async () => {
	const app = harness({ windows: true });
	app.emit("session_start");
	for (const path of [String.raw`\\server\share\red.png`, String.raw`\\?\C:\red.png`, "file://server/share/red.png"]) {
		assert.equal(app.feed(bracket(path)), undefined);
	}
	assert.deepEqual(app.feed(bracket(String.raw`Z:\mapped\red.png`)), { consume: true });
	assert.deepEqual(app.loaded, []);
	await tick();
	assert.deepEqual(app.loaded, [String.raw`Z:\mapped\red.png`]);
	assert.deepEqual(app.pasted, ["[Image 1]"]);
});

test("a re-evaluated image-paste module keeps its held images and counter across reload", async t => {
	const root = await mkdtemp(join(tmpdir(), "image-paste-reload-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "red.png"), png = solidPng();
	await writeFile(path, png);
	const pasteFile = async (app: ReturnType<typeof harness>) => {
		app.feed(bracket(`"${path}"`));
		for (let polls = 0; polls < 100 && !app.pasted.length; polls++) await delay(10);
	};
	const first = harness({}, "tui", [], imagePaste);
	first.emit("session_start", { reason: "startup" });
	await pasteFile(first);
	assert.deepEqual(first.pasted, ["[Image 1]"]);
	first.input("[Image 20]", "rpc");
	first.emit("session_shutdown", { reason: "reload" });
	const reloaded = (await import(new URL("../../extensions/image-paste.ts?reload", import.meta.url).href)).default;
	assert.notEqual(reloaded, imagePaste);
	const second = harness({}, "tui", [{ type: "message", message: { role: "user", content: "[Image 21]" } }], reloaded);
	second.emit("session_start", { reason: "reload" });
	assert.deepEqual(second.input("[Image 1]"), { action: "transform", text: "[Image 1]",
		images: [block({ data: png.toString("base64"), mimeType: "image/png" })] });
	await pasteFile(second);
	assert.deepEqual(second.pasted, ["[Image 22]"]);
	second.emit("session_shutdown", { reason: "quit" });
});

test("a timed-out native read does not start another gesture until the read actually finishes", async () => {
	const native = Promise.withResolvers<null>();
	const deadline = Promise.withResolvers<ClipboardResult>();
	const app = harness({ readClipboard: signal => {
		const read = readClipboard(signal, { platform: "win32", env: {}, timeoutMs: 10, run: async () => assert.fail("no commands"),
			native: () => ({ getImage: () => native.promise, getText: async () => assert.fail("no late text read") }) });
		void read.result.then(deadline.resolve);
		return read;
	} });
	app.emit("session_start");
	app.feed(bracket());
	app.feed(bracket("red.png"));
	assert.deepEqual(await deadline.promise, { kind: "timeout" });
	await tick();
	assert.deepEqual(app.loaded, []);
	assert.deepEqual(app.notices, ["Reading the clipboard timed out."]);
	native.resolve(null);
	await tick();
	assert.deepEqual(app.loaded, ["/work/red.png"]);
	assert.deepEqual(app.pasted, ["[Image 1]"]);
});

test("incomplete and over-dimensioned images give their notices and preserve pasted path text", async () => {
	const png = solidPng();
	const large = Buffer.from(png);
	large.writeUInt32BE(50_000_001, 16);
	const app = harness({ loadFile: path => loadImageBytes(path.endsWith("large.png") ? large : png.subarray(0, -1)) });
	app.emit("session_start");
	const paths = ['  "./large.png"\r\n', "'./partial.png'"];
	for (const text of paths) app.feed(bracket(text));
	await tick();
	assert.deepEqual(app.pasted, paths);
	assert.deepEqual(app.notices, ["That image is too large.", "That file is not a complete image."]);
});
