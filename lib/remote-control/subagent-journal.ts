// Locate branch witnesses in the actual parent JSONL. The index is a seek hint, never a grant:
// re-open the regular file and check the complete row, including both record boundaries, at use.
import { STATUS_MAX_BYTES, type readBounded, type ReadBudget } from "./subagent-files.ts";
import { SessionRecords } from "./subagent-records.ts";

type Location = { entryId: string; from: number; length: number };
export class ParentJournal {
	private locations = new Map<string, Location>();
	private key?: string;
	private revision?: string;
	private size = 0;
	private offset = 0;
	private skipping = false;
	more = false;

	async update(file: string, witnesses: ReadonlyMap<string, string>, read: typeof readBounded, budget: ReadBudget, signal: AbortSignal): Promise<void> {
		const stat = await read(file, 0, 0, signal);
		if (!stat || stat.key !== this.key || stat.size < this.size || (stat.size === this.size && stat.revision !== this.revision)) {
			this.locations.clear(); this.offset = 0; this.skipping = false;
		}
		this.key = stat?.key; this.revision = stat?.revision; this.size = stat?.size ?? 0;
		this.more = false;
		if (!stat || this.offset >= stat.size) return;
		const wanted = new Set(witnesses.values());
		for (const [run, loc] of this.locations) if (witnesses.get(run) !== loc.entryId) this.locations.delete(run);
		const from = this.offset, max = Math.min(STATUS_MAX_BYTES, budget.remaining);
		const part = await read(file, max, from, signal, budget);
		if (!part || part.key !== this.key || part.from !== from) return;
		let start = 0;
		for (let nl; (nl = part.buf.indexOf(10, start)) !== -1; start = nl + 1) {
			if (!this.skipping) try {
				const row = JSON.parse(part.buf.toString("utf8", start, nl));
				if (wanted.has(row?.id)) {
					const proof = new SessionRecords(); proof.entry(row);
					for (const run of proof.runs) if (witnesses.get(run) === row.id) {
						this.locations.set(run, { entryId: row.id, from: from + start, length: nl + 1 - start });
					}
				}
			} catch { /* Not an entry. */ }
			this.skipping = false;
		}
		if (part.buf.length - start >= STATUS_MAX_BYTES) this.skipping = true;
		this.offset = from + (this.skipping ? part.buf.length : start);
		this.more = from + part.buf.length < part.size;
	}

	located(run: string, entryId?: string): boolean { return !!entryId && this.locations.get(run)?.entryId === entryId; }

	async confirms(file: string, run: string, entryId: string, read: typeof readBounded, budget: ReadBudget, signal: AbortSignal): Promise<boolean> {
		const loc = this.locations.get(run);
		if (!loc || loc.entryId !== entryId) return false;
		const prefix = loc.from > 0 ? 1 : 0;
		const part = await read(file, loc.length + prefix, loc.from - prefix, signal, budget);
		if (!part || part.key !== this.key || part.from !== loc.from - prefix || part.buf.length !== loc.length + prefix ||
			(prefix && part.buf[0] !== 10) || part.buf.at(-1) !== 10) return false;
		try {
			const row = JSON.parse(part.buf.toString("utf8", prefix));
			if (row?.id !== entryId) return false;
			const proof = new SessionRecords(); proof.entry(row);
			return proof.runSet.has(run);
		} catch { return false; }
	}
}
