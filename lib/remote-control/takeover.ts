import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const MOVE_WAIT_MS = 120_000;
export const MOVE_RECEIPT = "Moved to Pi Remote. This terminal is free.";
export const END_RECEIPT = "Ended from Pi Remote.";
export const RELEASE_GATE = "pi-rc:release";

type IdleWait = {
	idle: () => boolean;
	now?: () => number;
	pause?: (ms: number) => Promise<unknown>;
};

async function waitForHandoffIdle(d: IdleWait, check: () => void, onIdle: () => void | Promise<unknown>, checkIdle?: () => Promise<void>) {
	const now = d.now ?? (() => performance.now());
	const pause = d.pause ?? sleep;
	const deadline = now() + MOVE_WAIT_MS;
	for (;;) {
		check();
		if (now() >= deadline) throw Error("timeout");
		if (d.idle()) {
			if (!checkIdle) return onIdle();
			await checkIdle();
			check();
			if (now() >= deadline) throw Error("timeout");
			if (d.idle()) return onIdle();
		}
		await pause(Math.min(100, deadline - now()));
	}
}
type MoveState = { t: "move_state"; state: "waiting" | "moving" } | { t: "move_state"; state: "failed"; reason: string };
type Adopt = { t: "adopt"; sessionId: string; file: string; pid: number; check?: true };
type LocalRequest = (request: object) => Promise<unknown>;
type MoveJob = { failure?: string };
type MoveDeps = IdleWait & {
	request: LocalRequest;
	busy: () => boolean;
	blocked: () => boolean;
	checkBlocked: () => Promise<boolean>;
	state: (state: MoveState) => void;
	commit: () => void;
};

export class SessionMove {
	private job?: MoveJob;
	private d: MoveDeps;
	get active() { return this.job !== undefined; }
	constructor(d: MoveDeps) { this.d = d; }

	cancel(reason = "busy") {
		if (this.job) this.job.failure ??= reason;
	}

	async prepare(session: Omit<Adopt, "t" | "check">, onFailed?: (reason: string) => void): Promise<(accepted: boolean) => void> {
		if (this.job) throw Error("busy");
		const job: MoveJob = this.job = {};
		const check = () => {
			if (job.failure || this.d.busy()) throw Error(job.failure ?? "busy");
			if (this.d.blocked()) throw Error("blocked");
		};
		const adopt = { t: "adopt", ...session } as const;
		try {
			check();
			if (await this.d.checkBlocked()) throw Error("blocked");
			await this.d.request({ ...adopt, check: true });
			check();
		} catch (err) {
			this.job = undefined;
			throw err;
		}
		return (accepted) => {
			if (!accepted) { this.job = undefined; return; }
			void this.waitAndAdopt(adopt, check, onFailed);
		};
	}

	private async waitAndAdopt(adopt: Adopt, check: () => void, onFailed?: (reason: string) => void) {
		this.d.state({ t: "move_state", state: "waiting" });
		try {
			await waitForHandoffIdle(this.d, check, () => this.d.request(adopt), async () => {
				if (await this.d.checkBlocked()) throw Error("blocked");
			});
			check();
			if (!this.d.idle()) throw Error("busy");
			this.d.state({ t: "move_state", state: "moving" });
			this.d.commit();
			// Remain gated until the extension instance goes away.
		} catch (err) {
			this.job = undefined;
			const reason = err instanceof Error ? err.message : "not_available";
			this.d.state({ t: "move_state", state: "failed", reason });
			onFailed?.(reason);
		}
	}
}

type EndState = { t: "end_state"; state: "failed"; reason: "timeout" };
type EndDeps = IdleWait & {
	busy: () => boolean;
	state: (state: EndState) => void;
	commit: () => void;
};

export class SessionEnd {
	private job?: symbol;
	private readonly d: EndDeps;
	get active() { return this.job !== undefined; }
	constructor(d: EndDeps) { this.d = d; }

	prepare(): (accepted: boolean) => void {
		if (this.active || this.d.busy()) throw Error("busy");
		const job = this.job = Symbol();
		return (accepted) => {
			if (this.job !== job) return;
			if (accepted) void this.waitAndEnd(job);
			else this.cancel();
		};
	}

	cancel() { this.job = undefined; }

	private async waitAndEnd(job: symbol) {
		try {
			await waitForHandoffIdle(this.d, () => {
				if (this.job !== job) throw Error("not_available");
			}, () => this.d.commit());
			// Remain gated until the extension instance goes away.
		} catch (err) {
			if (this.job !== job) return;
			this.cancel();
			if (err instanceof Error && err.message === "timeout") this.d.state({ t: "end_state", state: "failed", reason: "timeout" });
		}
	}
}

type HostedRow = { sessionId: string; cwd: string; name: string | null; busy: boolean };

export async function takeSession(prefix: string | undefined, d: {
	check: () => Promise<void>;
	request: LocalRequest;
	pick: (choices: string[]) => Promise<string | undefined>;
	switchSession: (file: string) => Promise<{ cancelled: boolean }>;
}) {
	await d.check();
	const data = await d.request({ t: "hosted" }) as { sessions?: HostedRow[] } | undefined;
	const rows = Array.isArray(data?.sessions) ? data.sessions : [];
	if (!rows.length) throw Error("No saved sessions are hosted by pi-rc.");
	let row: HostedRow | undefined;
	if (prefix) {
		const options = rows.filter(r => r.sessionId.startsWith(prefix));
		row = options.find(r => r.sessionId === prefix);
		if (!row && options.length !== 1) throw Error(options.length ? "That session ID prefix is ambiguous." : "No hosted session matches that ID.");
		row ??= options[0];
	} else {
		const choices = rows.map(r => `${r.name || "Untitled"} · ${r.cwd}${r.busy ? " · busy" : ""} [${r.sessionId}]`);
		const chosen = await d.pick(choices);
		if (!chosen) return;
		row = rows[choices.indexOf(chosen)];
	}
	if (!row) return;
	if (row.busy) throw Error("busy");
	await d.check();
	const released = await d.request({ t: "release", sessionId: row.sessionId }) as { file?: string } | undefined;
	try {
		const file = released?.file;
		if (typeof file !== "string" || !isAbsolute(file) || (await d.switchSession(file)).cancelled) throw Error();
	} catch {
		throw Error("Could not switch to the session. It is offline and can be resumed.");
	}
}
