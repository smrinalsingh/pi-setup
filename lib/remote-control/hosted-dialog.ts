import { dialogDetails, type DialogTracker } from "./dialogs.ts";

export const HOSTED_DIALOG = "remote-control:dialog";
export const HOSTED_DIALOG_ACK_MS = 2_000;
export const rpcDialogIdOK = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 128;

/** Pi passes a truthy timeout straight to Node's setTimeout and sends no close record at expiry. */
export function hostedDialogExpiry(timeout: unknown, now: number): number | undefined {
	if (typeof timeout !== "number" || !timeout) return;
	return now + (timeout >= 1 && timeout <= 2_147_483_647 ? Math.trunc(timeout) : 1);
}

export class HostedDialogs {
	private pending = new Map<string, () => void>();
	private dialogs: DialogTracker;
	private send: (message: object) => boolean;
	private ownPanelOpen: () => boolean;
	private waiting: () => boolean;
	private note: (title: string) => void;

	constructor(dialogs: DialogTracker, send: (message: object) => boolean, ownPanelOpen: () => boolean,
		waiting: () => boolean, note: (title: string) => void) {
		this.dialogs = dialogs;
		this.send = send;
		this.ownPanelOpen = ownPanelOpen;
		this.waiting = waiting;
		this.note = note;
	}

	receive(raw: unknown): void {
		const r = raw as { t?: unknown; op?: unknown; id?: unknown; dialog?: unknown; expiresAt?: unknown; ackBy?: unknown; title?: unknown } | null;
		if (r?.t !== HOSTED_DIALOG || !rpcDialogIdOK(r.id)) return;
		const id = r.id;
		if (r.op === "close" || r.op === "fallback") {
			this.pending.get(id)?.();
			this.pending.delete(id);
			if (r.op === "fallback" && !this.ownPanelOpen() && typeof r.title === "string") this.note(r.title);
			return;
		}
		if (r.op !== "open" || this.pending.has(id) || typeof r.ackBy !== "number" || Date.now() >= r.ackBy) return;
		const dialog = dialogDetails(r.dialog);
		if (!dialog) return;
		const expiresAt = typeof r.expiresAt === "number" && Number.isSafeInteger(r.expiresAt) ? r.expiresAt : undefined;
		if (!this.send({ t: HOSTED_DIALOG, op: "ack", id })) return;
		// /rc commands must not expose a dialog. The hosted child has no local input to fall back to.
		if (this.ownPanelOpen()) {
			this.send({ t: HOSTED_DIALOG, op: "answer", id, answer: { cancelled: true } });
			return;
		}
		const close = this.waiting() && this.dialogs.open(dialog, expiresAt, answer => {
			this.pending.delete(id);
			if (!this.send({ t: HOSTED_DIALOG, op: "answer", id, answer })) throw new Error("gone");
		});
		if (close) this.pending.set(id, close);
		else this.send({ t: HOSTED_DIALOG, op: "forget", id });
	}

	/** Pi's coalesced end means there are no remaining native UI promises in this waiting span. */
	clear(): void {
		for (const [id, close] of this.pending) {
			close();
			this.send({ t: HOSTED_DIALOG, op: "forget", id });
		}
		this.pending.clear();
	}
}
