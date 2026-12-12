// The input event is before pi admits/expands a message. Keep this shadow queue for display and
// image recovery, not as the source of text to send after Stop.
import type { PromptImage } from "./remote-prompt.ts";

export const PENDING_LIMIT = 20;
const PENDING_TEXT_LIMIT = 2000;
const IMAGE_LIMIT = 4;
const IMAGE_BYTES_PER_MESSAGE = 8 * 1024 * 1024; // Base64 characters, not decoded bytes.
const IMAGE_BYTES_TOTAL = 32 * 1024 * 1024;
const PENDING_ID_KEY = Symbol.for("pi-setup.remote-control.pending-id.v1");
const processState = globalThis as typeof globalThis & { [PENDING_ID_KEY]?: bigint };

function pendingId() {
	// Pi reloads extension modules inside the same process.
	const id = processState[PENDING_ID_KEY] = (processState[PENDING_ID_KEY] ?? 0n) + 1n;
	return `q${id.toString(16)}`;
}

export type PendingMode = "steer" | "followUp";
export type QueueTexts = { steering: string[]; followUp: string[] };
export type PendingEntry = {
	id: string;
	mode: PendingMode;
	text: string;
	display: string;
	expansion?: "skill" | "prompt";
	imageCount: number;
	images: readonly PromptImage[];
	imageSize: number;
};

function displayText(text: string): string {
	const chars: string[] = [];
	for (const ch of text) {
		if (/\p{Cc}/u.test(ch)) continue;
		if (chars.length === PENDING_TEXT_LIMIT) {
			chars[PENDING_TEXT_LIMIT - 1] = "…";
			break;
		}
		chars.push(ch);
	}
	return chars.join("");
}

// Skills have a stable name in pi's expanded text. Prompt templates have no identifying marker.
function expandedSkill(entry: PendingEntry, text: string): boolean {
	const name = entry.text.match(/^\/skill:([^ ]+)/)?.[1];
	return entry.expansion === "skill" && !!name && text.startsWith(`<skill name="${name}" `);
}

function matches(entry: PendingEntry, text: string): boolean {
	return text === entry.text || expandedSkill(entry, text);
}

export class PendingMessages {
	private readonly steering: PendingEntry[] = [];
	private readonly followUp: PendingEntry[] = [];
	private imageSize = 0;

	private readonly attachments?: (text: string) => { text: string; files: readonly unknown[] } | undefined;

	constructor(attachments?: PendingMessages["attachments"]) { this.attachments = attachments; }

	get queued() { return this.steering.length + this.followUp.length; }
	entries() { return [...this.steering, ...this.followUp]; }

	state() {
		const steers = this.steering.slice(0, PENDING_LIMIT);
		const entries = steers.concat(this.followUp.slice(0, PENDING_LIMIT - steers.length));
		return { queued: this.queued, pending: entries.map(({ id, mode, text, display, imageCount }) => {
			const projected = text.includes("Attached file: ") ? this.attachments?.(text) : undefined;
			return { id, mode, text: projected?.files.length ? displayText(projected.text) : display, images: imageCount,
				...(projected?.files.length && { attachments: projected.files.length }) };
		}) };
	}

	input(text: string, mode: PendingMode | undefined, images: readonly PromptImage[] = [], expansion?: PendingEntry["expansion"]) {
		if (!mode) return;
		const size = images.reduce((n, image) => n + image.data.length, 0);
		const keep = images.length <= IMAGE_LIMIT && size <= IMAGE_BYTES_PER_MESSAGE && this.imageSize + size <= IMAGE_BYTES_TOTAL;
		const entry = { id: pendingId(), mode, text, display: displayText(text), expansion, imageCount: images.length,
			images: keep ? [...images] : [], imageSize: keep ? size : 0 };
		this.imageSize += entry.imageSize;
		(mode === "steer" ? this.steering : this.followUp).push(entry);
		return this.state();
	}

	delivered(text: string, hasPending: boolean, startingPrompt = false) {
		if (!hasPending) return this.clear();
		if (startingPrompt) return;
		const queues = [this.steering, this.followUp];
		const queue = queues.find(([head]) => head && matches(head, text))
			?? queues.find(([head]) => head?.imageCount && text.startsWith(`${head.text}\n\n`))
			?? queues.find(([head]) => head?.expansion === "prompt");
		if (!queue) return;
		this.imageSize -= queue.shift()!.imageSize;
		return this.state();
	}

	reconcile(hasPending: boolean) { if (!hasPending) return this.clear(); }

	clear() {
		if (!this.queued) return;
		this.steering.length = this.followUp.length = this.imageSize = 0;
		return this.state();
	}
}
