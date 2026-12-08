import type { ExtensionAPI, ExtensionContext, InputEventResult, SessionEntry } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { readClipboard } from "../lib/image-paste/clipboard.ts";
import { loadImageBytes, loadImageFile, type CapturedImage, type LoadedImage } from "../lib/image-paste/load.ts";
import { hasImageExtension, localPath, parseImagePaths } from "../lib/image-paste/paths.ts";
import { CaptureQueue } from "../lib/image-paste/queue.ts";
import { ImageRegistry, MAX_HELD_BYTES } from "../lib/image-paste/registry.ts";

const PASTE_START = "\x1b[200~", PASTE_END = "\x1b[201~";
const CAPTURE = "image-paste:capture";
const MAX_VISIBLE_PASTE_LENGTH = 1_000;
const TOO_MUCH_TO_HOLD = "Those images are too large to hold together (64 MB).";

// Pi re-evaluates extension modules on /reload. Keep the counter and its bindings in this process.
const stateKey = Symbol.for("pi-setup.image-paste.state");
type ImagePasteState = { images: ImageRegistry; queue: CaptureQueue };
const processState = (globalThis as typeof globalThis & { [stateKey]?: ImagePasteState })[stateKey] ??=
	{ images: new ImageRegistry(), queue: new CaptureQueue() };

const dependencies = {
	windows: process.platform === "win32",
	child: process.env.PI_SUBAGENT_CHILD === "1",
	home: homedir,
	readClipboard: (signal: AbortSignal) => readClipboard(signal),
	loadFile: loadImageFile,
	loadBytes: loadImageBytes,
	state: processState,
};

type PasteItem = { text: string; path?: string };

function observeHistory(images: ImageRegistry, entries: SessionEntry[]): void {
	const observeContent = (content: string | readonly { type: string; text?: string }[]) => {
		if (typeof content === "string") images.observe(content);
		else for (const block of content) if (block.type === "text" && block.text) images.observe(block.text);
	};
	for (const entry of entries) {
		if (entry.type === "message") {
			const message = entry.message;
			if ("content" in message) observeContent(message.content);
			else if ("summary" in message) images.observe(message.summary);
			else if (message.role === "bashExecution") {
				images.observe(message.command);
				images.observe(message.output);
			}
		} else if (entry.type === "custom_message") observeContent(entry.content);
		else if (entry.type === "context_edit" && entry.replacement) observeContent(entry.replacement.content);
		else if (entry.type === "compaction" || entry.type === "branch_summary") images.observe(entry.summary);
	}
}

function loadWarning(kind: Exclude<LoadedImage["kind"], "image">, clipboard = false): string | undefined {
	switch (kind) {
		case "too-large": return clipboard ? "The clipboard image is larger than 20 MB." : "That file is larger than 20 MB.";
		case "too-many-pixels": return "That image is too large.";
		case "incomplete": return "That file is not a complete image.";
	}
}

export function bindImagePaste(pi: ExtensionAPI, deps: typeof dependencies) {
	if (deps.child) return;
	let closeSession: (() => void) | undefined;
	const keepImages = (reason: string) => reason === "fork" || reason === "reload";
	const close = () => { closeSession?.(); closeSession = undefined; };
	pi.on("session_shutdown", event => {
		if (!closeSession) return;
		close();
		if (!keepImages(event.reason)) deps.state.images.dropHeld();
	});
	pi.on("session_start", (event, ctx) => {
		close();
		if (ctx.mode !== "tui") return;
		if (!keepImages(event.reason)) deps.state.images.dropHeld();
		observeHistory(deps.state.images, ctx.sessionManager.getEntries());
		closeSession = bindSession(pi, ctx, deps);
	});
}

function bindSession(pi: ExtensionAPI, ctx: ExtensionContext, deps: typeof dependencies): () => void {
	const paths = { cwd: ctx.cwd, home: deps.home(), windows: deps.windows };
	const { images, queue } = deps.state;
	let lastMarkerDraft: string | undefined;
	const notify = (message: string) => ctx.ui.notify(message, "warning");
	const pasteText = (text: string) => {
		lastMarkerDraft = undefined;
		// The API wraps the text in a synthetic paste. Never let clipboard content terminate that wrapper early.
		ctx.ui.pasteToEditor(text.replace(/\x1b\[20[01]~/g, ""));
	};
	const pasteMarkers = (text: string) => {
		// Keep even unusually large marker numbers below pi's paste collapse threshold.
		for (let start = 0; start < text.length; start += MAX_VISIBLE_PASTE_LENGTH) {
			ctx.ui.pasteToEditor(text.slice(start, start + MAX_VISIBLE_PASTE_LENGTH));
		}
	};
	const noImage = () => notify(deps.windows
		? "No image on the clipboard. For a copied file, paste with Ctrl+V."
		: "No image on the clipboard.");
	const imageRejection = (context: ExtensionContext) => pi.getSettings().images?.blockImages
		? "Image reading is disabled."
		: context.model?.input.includes("image") ? undefined : "This model does not take images.";
	const insert = (items: (string | CapturedImage)[], fallback: () => void) => {
		const captured = items.filter(item => typeof item !== "string");
		if (captured.length) {
			const rejection = imageRejection(ctx);
			if (rejection) { notify(rejection); fallback(); return; }
		}
		const numbers = images.add(captured);
		if (!numbers) { notify(TOO_MUCH_TO_HOLD); fallback(); return; }
		const markers = numbers.map(number => `[Image ${number}]`);
		if (markers.length === items.length) {
			const adjacent = lastMarkerDraft !== undefined && lastMarkerDraft === ctx.ui.getEditorText();
			pasteMarkers((adjacent ? " " : "") + markers.join(" "));
			lastMarkerDraft = ctx.ui.getEditorText();
			return;
		}
		if (!markers.length) { fallback(); return; }
		// Keep each marker group outside pi's collapsed paste text, while preserving clipboard order.
		lastMarkerDraft = undefined;
		for (let i = 0, marker = 0; i < items.length;) {
			const start = i;
			const isText = typeof items[i] === "string";
			const group: string[] = [];
			do {
				const item = items[i++];
				group.push(typeof item === "string" ? item : markers[marker++]);
			} while (i < items.length && (typeof items[i] === "string") === isText);
			const text = (start ? "\n" : "") + group.join(isText ? "\n" : " ");
			if (isText) pasteText(text);
			else pasteMarkers(text);
		}
	};
	const captureFiles = async (items: PasteItem[], signal: AbortSignal, fromText?: string) => {
		const fallback = () => pasteText(fromText ?? items.map(item => item.text).join("\n"));
		if (items.some(item => item.path)) {
			const rejection = imageRejection(ctx);
			if (rejection) { notify(rejection); fallback(); return; }
		}
		const captured: (string | CapturedImage)[] = [];
		let heldBytes = 0;
		for (const { text, path } of items) {
			if (!path) { captured.push(text); continue; }
			const loaded = await deps.loadFile(path).catch(() => ({ kind: "invalid" } as const));
			if (signal.aborted) return;
			if (loaded.kind === "image") {
				heldBytes += loaded.image.data.length;
				if (heldBytes > MAX_HELD_BYTES) { notify(TOO_MUCH_TO_HOLD); fallback(); return; }
				captured.push(loaded.image);
			} else {
				const warning = loadWarning(loaded.kind);
				if (warning) { notify(warning); fallback(); return; }
				if (fromText !== undefined) { fallback(); return; }
				captured.push(text);
			}
		}
		insert(captured, fallback);
	};
	const capturePaths = (names: string[], text: string, signal: AbortSignal) =>
		captureFiles(names.map(path => ({ path, text: path })), signal, text);
	const captureClipboard = async (signal: AbortSignal) => {
		const read = deps.readClipboard(signal);
		try {
			const clipboard = await read.result;
			if (signal.aborted) return;
			switch (clipboard.kind) {
				case "files": {
					const items = clipboard.paths.filter(name => name && !/[\x00-\x1f\x7f-\x9f]/.test(name)).map(name => {
						const path = localPath(name, paths);
						return { text: path ?? name, path: path && hasImageExtension(path) ? path : undefined };
					});
					if (items.length) await captureFiles(items, signal);
					else noImage();
					return;
				}
				case "text": {
					const names = parseImagePaths(clipboard.text, paths);
					if (names) await capturePaths(names, clipboard.text, signal);
					else pasteText(clipboard.text);
					return;
				}
				case "image": {
					const rejection = imageRejection(ctx);
					if (rejection) { notify(rejection); return; }
					const loaded = await deps.loadBytes(clipboard.bytes);
					if (signal.aborted) return;
					if (loaded.kind === "image") insert([loaded.image], () => {});
					else {
						const warning = loadWarning(loaded.kind, true);
						if (warning) notify(warning);
						else noImage();
					}
					return;
				}
				case "unreadable": notify("pi could not read the clipboard."); return;
				case "missing": notify(`${clipboard.tool} is not installed, so pi cannot read the clipboard.`); return;
				case "timeout": notify("Reading the clipboard timed out."); return;
				case "too-large": notify("The clipboard content is larger than 20 MB."); return;
				case "too-many-files": notify("Paste no more than 8 files at a time."); return;
				case "empty": noImage(); return;
			}
		} finally { await read.finished; }
	};
	const enqueue = (capture: (signal: AbortSignal) => Promise<void>, originalText?: string) => {
		const accepted = queue.add(async signal => {
			try { await capture(signal); }
			catch {
				if (signal.aborted) return;
				notify("Could not paste the image.");
				if (originalText !== undefined) pasteText(originalText);
			}
		});
		if (!accepted) notify("Still reading the last paste.");
		return accepted;
	};
	const offTerminal = ctx.ui.onTerminalInput(data => {
		if (data.startsWith(PASTE_START) && data.endsWith(PASTE_END)) {
			const text = data.slice(PASTE_START.length, -PASTE_END.length);
			if (!text) {
				enqueue(captureClipboard);
				return { consume: true };
			}
			const names = parseImagePaths(text, paths);
			if (names && enqueue(signal => capturePaths(names, text, signal), text)) return { consume: true };
		}
		lastMarkerDraft = undefined;
	});
	const offCapture = pi.events.on(CAPTURE, (request: unknown) => {
		if (!request || typeof request !== "object" || (request as { handled?: boolean }).handled) return;
		(request as { handled?: boolean }).handled = true;
		enqueue(captureClipboard);
	});
	const offInput = pi.on("input", (event, context): InputEventResult | void => {
		images.observe(event.text);
		if (context.mode !== "tui" || event.source !== "interactive") return;
		lastMarkerDraft = undefined;
		if (queue.cancel()) notify("That paste arrived after the message was sent. Paste it again.");
		// Pi doesn't export template expansion; input sees the submitted text before expansion.
		const resolved = images.resolve(event.text);
		if (resolved.missing.length) notify(`Image ${resolved.missing[0]} was no longer held and was not sent.`);
		if (!resolved.images.length) return;
		const rejection = imageRejection(context);
		if (rejection) { notify(rejection); return; }
		return { action: "transform", text: event.text, images: [
			...(event.images ?? []), ...resolved.images.map(image => ({ type: "image" as const, ...image })),
		] };
	});
	return () => {
		queue.cancel();
		offTerminal();
		offCapture();
		offInput();
	};
}

export default function imagePaste(pi: ExtensionAPI) {
	bindImagePaste(pi, dependencies);
}
