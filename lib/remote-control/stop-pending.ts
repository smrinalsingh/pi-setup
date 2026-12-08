import type { PendingEntry, PendingMode, QueueTexts } from "./pending-messages.ts";
import type { PromptImage } from "./remote-prompt.ts";

export const WAITING_NOT_SENT = "Waiting messages not sent";
export const WAITING_NOT_SENT_ENTRY = "remote-control:waiting-not-sent";
export const IMAGES_NOT_RESENT = "Images not resent";
export const IMAGES_NOT_RESENT_ENTRY = "remote-control:images-not-resent";
type Editor = { getEditorText(): string; setEditorText(text: string): void };
export type StopQueue = { texts: string[]; images: PromptImage[]; imagesOmitted: number };

function stopQueue(texts: string[], entries: readonly PendingEntry[], aligned: (mode: PendingMode) => boolean): StopQueue {
	const images: PromptImage[] = [];
	let imagesOmitted = 0;
	for (const entry of entries) {
		const retained = aligned(entry.mode) ? entry.images : [];
		images.push(...retained);
		imagesOmitted += entry.imageCount - retained.length;
	}
	return { texts, images, imagesOmitted };
}

export function takeTerminalQueue(editor: Editor, draft: string, entries: readonly PendingEntry[]): StopQueue | undefined {
	let text = editor.getEditorText();
	if (draft.trim()) {
		const suffix = `\n\n${draft}`;
		if (text === draft) text = ""; // Pi drops an all-blank queue prefix (e.g. an image-only waiter).
		else if (text.endsWith(suffix)) text = text.slice(0, -suffix.length);
		else return; // Leave pi's restored editor alone if the draft does not line up.
	}
	editor.setEditorText(draft);
	// The terminal exposes only the joined text. Check the whole literal prefix when possible;
	// for expansions, the tracker's per-mode FIFO order is the only record of the entries.
	const tracked = entries.map(entry => entry.text).join("\n\n");
	const aligned = entries.some(entry => entry.expansion) || (tracked.trim() ? tracked : "") === text;
	return stopQueue([text], entries, () => aligned);
}

export function restoreTerminalQueue(editor: Editor, texts: string[]) {
	const draft = editor.getEditorText();
	const restored = [texts.join("\n\n"), draft].filter(Boolean).join("\n\n");
	if (restored !== draft) editor.setEditorText(restored);
}

export async function takeHostedQueue(clear: () => Promise<QueueTexts>, entries: readonly PendingEntry[], fail: (texts: string[]) => void) {
	try {
		const { steering, followUp } = await clear();
		const trackedSteers = entries.filter(entry => entry.mode === "steer").length;
		const aligned = { steer: trackedSteers === steering.length, followUp: entries.length - trackedSteers === followUp.length };
		return stopQueue([...steering, ...followUp], entries, mode => aligned[mode]);
	} catch { fail(entries.map(entry => entry.text)); }
}

export function stopReplayContent({ texts, images }: StopQueue) {
	const text = texts.join("\n\n");
	if (!text.trim() && !images.length) return;
	return [{ type: "text" as const, text }, ...images];
}
