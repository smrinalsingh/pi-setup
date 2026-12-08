import { ShellSession, type JobIds, type ShellView } from "./runner.ts";
import { clock, type Clock, type Notice } from "./wakes.ts";

type Manager = { getSessionId(): string };
export const SHELLS_KEY = Symbol.for("pi-setup.shells.v1");
export type Deliver = (notices: Notice[], triggerTurn: boolean, warning?: string) => void;
interface WakeBudget {
	limit: number;
	used: number;
	warned: boolean;
}

/** Never keep a pi/ctx callback across the unbound part of a reload. Only the owner and bounded queues survive. */
export class Binding {
	readonly session: ShellSession;
	private deliver?: Deliver;
	private ready?: () => boolean;
	private compactions = 0;
	private busy = false;
	private held = false;
	private budget: WakeBudget;
	constructor(session: ShellSession, budget: WakeBudget) {
		this.session = session;
		this.budget = budget;
	}
	bind(deliver?: Deliver, ready?: () => boolean) {
		this.deliver = deliver;
		this.ready = ready;
		this.refresh();
	}
	compact(active: boolean) {
		this.compactions = Math.max(0, this.compactions + (active ? 1 : -1));
		this.refresh();
	}
	agentStart() {
		this.busy = true;
		this.refresh();
	}
	agentEnd(aborted: boolean) {
		this.busy = true; // Stay quiet through tool completion, retry, and settlement.
		if (aborted) this.held = true;
		this.refresh();
	}
	agentSettled(aborted: boolean) {
		this.busy = false;
		if (aborted) this.held = true;
		this.refresh();
	}
	ownerPrompt() {
		this.held = false;
		this.budget.used = 0;
		this.budget.warned = false;
	}
	private refresh() {
		const deliver = this.deliver;
		if (!deliver || this.compactions || this.busy) return this.session.wakes.bind();
		this.session.wakes.bind((notices) => {
			const wantsTurn = notices.some((n) => !n.noTurn);
			const exhausted = this.budget.used >= this.budget.limit;
			const warning = wantsTurn && exhausted && !this.budget.warned
				? `Shell wake budget used (${this.budget.limit} turns); appending without starting a turn until the next owner prompt.`
				: undefined;
			const trigger = wantsTurn && !exhausted && !this.held;
			deliver(notices, trigger, warning);
			if (trigger) this.budget.used++;
			if (warning) this.budget.warned = true;
		}, this.ready);
	}
}
interface Slot {
	id: string;
	binding: Binding;
	timer?: unknown;
	expires?: number;
	removeExit?: () => void;
}

export class ShellRegistry {
	private slots = new WeakMap<Manager, Slot>();
	// A session file may be reopened by another manager in this pi. Only its id
	// high-water mark and wake budget survive disposal; neither holds a process, log or pi callback.
	private history = new Map<string, { ids: JobIds; budget: WakeBudget }>();
	private turnLimit: number;
	private clock: Clock;
	private makeSession: (ids: JobIds) => ShellSession;
	private handoff: number;
	constructor(
		c: Clock = clock,
		makeSession = (ids: JobIds) => new ShellSession(c, undefined, undefined, ids),
		handoff = 60000,
		turnLimit = 50,
	) {
		this.turnLimit = turnLimit;
		this.clock = c;
		this.makeSession = makeSession;
		this.handoff = handoff;
	}
	private slot(manager: Manager) {
		const s = this.slots.get(manager);
		return s?.id === manager.getSessionId() && (s.expires === undefined || this.clock.now() < s.expires) ? s : undefined;
	}
	get(manager: Manager): ShellView | undefined {
		return this.slot(manager)?.binding.session.view;
	}
	acquire(manager: Manager): Binding {
		let slot = this.slot(manager);
		if (!slot) {
			const id = manager.getSessionId();
			const history = this.history.get(id) ?? {
				ids: { lastIssued: 0 },
				budget: { used: 0, warned: false, limit: this.turnLimit },
			};
			this.history.set(id, history);
			slot = { id, binding: new Binding(this.makeSession(history.ids), history.budget) };
			this.slots.set(manager, slot);
		}
		if (slot.timer !== undefined) this.clock.cancel(slot.timer);
		slot.timer = undefined;
		slot.expires = undefined;
		slot.removeExit?.();
		slot.removeExit = undefined;
		return slot.binding;
	}
	async release(manager: Manager, binding: Binding, reload: boolean) {
		const slot = this.slots.get(manager);
		if (!slot || slot.binding !== binding) return;
		binding.bind();
		const close = async () => {
			if (this.slots.get(manager) === slot) this.slots.delete(manager);
			try {
				await binding.session.close();
			} finally {
				slot.removeExit?.();
			}
		};
		if (!reload) return close();
		// Removed/failed extension: pi may quit before the rebind deadline. IPC disconnect makes
		// the group hosts clean up even then; remove the old owner's logs on synchronous process exit.
		const exiting = () => binding.session.removeLogs();
		process.once("exit", exiting);
		slot.removeExit = () => process.off("exit", exiting);
		slot.expires = this.clock.now() + this.handoff;
		slot.timer = this.clock.later(() => {
			void close().catch(() => process.emitWarning("Shells could not remove an expired session's logs"));
		}, this.handoff);
	}
}
export function shellRegistry() {
	const global = globalThis as typeof globalThis & { [SHELLS_KEY]?: ShellRegistry };
	return (global[SHELLS_KEY] ??= new ShellRegistry());
}
