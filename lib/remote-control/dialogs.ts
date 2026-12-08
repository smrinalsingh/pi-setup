// Data and limits shared by the agent's terminal and hosted dialog paths (DESIGN.md §23).
import { randomBytes } from "node:crypto";

export type DialogDetails = { title: string } & (
	| { method: "select"; options: string[] }
	| { method: "confirm"; message: string }
	| { method: "input"; placeholder?: string }
	| { method: "editor"; prefill?: string }
);
export type Dialog = DialogDetails & { id: string; expiresAt?: number; readOnly?: true; more: number };
export type DialogAnswer = { value: string } | { confirmed: boolean } | { cancelled: true };

const DIALOG_ID = /^d[0-9a-f]{1,32}$/;
const ANSWER_BYTES = 256 * 1024;
const PREFILL_BYTES = 32 * 1024;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const characters = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max * 2 && [...value].length <= max;
const bytes = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max && Buffer.byteLength(value) <= max;

export const isDialogMethod = (method: unknown): method is DialogDetails["method"] =>
	method === "select" || method === "confirm" || method === "input" || method === "editor";

/** Copy only the data for the actual method. Never shorten a dialog to make it answerable. */
export function dialogDetails(candidate: unknown): DialogDetails | undefined {
	if (!isRecord(candidate)) return;
	const { method, title, options, message, placeholder, prefill } = candidate;
	if (!characters(title, 200)) return;
	switch (method) {
		case "select": {
			if (!Array.isArray(options) || options.length < 1 || options.length > 100) return;
			const copy = Array.from(options);
			if (copy.every(option => characters(option, 500))) return { method, title, options: copy };
			return;
		}
		case "confirm":
			if (characters(message, 4000)) return { method, title, message };
			return;
		case "input":
			if (placeholder === undefined) return { method, title };
			if (characters(placeholder, 200)) return { method, title, placeholder };
			return;
		case "editor":
			if (prefill === undefined) return { method, title };
			if (bytes(prefill, PREFILL_BYTES)) return { method, title, prefill };
	}
}

export function dialogAnswer(candidate: unknown): DialogAnswer | undefined {
	if (!isRecord(candidate)) return;
	if (Number("value" in candidate) + Number("confirmed" in candidate) + Number("cancelled" in candidate) !== 1) return;
	if (candidate.cancelled === true) return { cancelled: true };
	if (typeof candidate.confirmed === "boolean") return { confirmed: candidate.confirmed };
	if (bytes(candidate.value, ANSWER_BYTES)) return { value: candidate.value };
}

export function answerFits(details: DialogDetails, answer: DialogAnswer): boolean {
	if ("cancelled" in answer) return true;
	if (details.method === "confirm") return "confirmed" in answer;
	return "value" in answer && (details.method !== "select" || details.options.includes(answer.value));
}

type OpenDialog = {
	details: DialogDetails;
	expiresAt?: number;
	timer?: ReturnType<typeof setTimeout>;
	answer?: (answer: DialogAnswer) => void;
};

export class DialogTracker {
	private openDialogs = new Map<string, OpenDialog>();
	private changed: () => void;
	private now: () => number;

	constructor(changed: () => void, now = Date.now) {
		this.changed = changed;
		this.now = now;
	}

	get state(): Dialog | null {
		const now = this.now();
		let oldest: Dialog | null = null;
		let count = 0;
		for (const [id, entry] of this.openDialogs) {
			const { details, expiresAt, answer } = entry;
			if (expiresAt !== undefined && expiresAt <= now) continue;
			count++;
			if (!oldest || (oldest.readOnly && answer)) {
				oldest = { id, ...details, ...(expiresAt !== undefined && { expiresAt }), ...(!answer && { readOnly: true }), more: 0 };
			}
		}
		if (oldest) oldest.more = count - 1;
		return oldest;
	}

	open(details: DialogDetails, expiresAt: number | undefined, answer?: OpenDialog["answer"]): (() => void) | undefined {
		const delay = expiresAt === undefined ? undefined : expiresAt - this.now();
		if (delay !== undefined && delay <= 0) return;
		const id = `d${randomBytes(16).toString("hex")}`;
		const close = () => this.remove(id);
		// Longer TUI countdowns still close via the local promise; avoid Node's 1 ms overflow fallback.
		const timer = delay !== undefined && delay <= 2_147_483_647 ? setTimeout(close, delay) : undefined;
		timer?.unref?.();
		this.openDialogs.set(id, { details, expiresAt, timer, answer });
		this.changed();
		return close;
	}

	private remove(id: string): void {
		const entry = this.openDialogs.get(id);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.openDialogs.delete(id);
		this.changed();
	}

	answer(command: unknown): object {
		const answer = dialogAnswer(command);
		const id = isRecord(command) ? command.id : undefined;
		if (!answer || typeof id !== "string" || !DIALOG_ID.test(id)) throw new Error("bad_request");
		const entry = this.openDialogs.get(id);
		if (entry?.expiresAt !== undefined && entry.expiresAt <= this.now()) {
			this.remove(id);
			throw new Error("gone");
		}
		if (!entry) throw new Error("gone");
		if (!entry.answer || !answerFits(entry.details, answer)) throw new Error("bad_request");
		this.remove(id); // Retire the id before invoking either UI or IPC.
		entry.answer(answer);
		return {};
	}
}
