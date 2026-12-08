import type { ExtensionUIContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import { dialogDetails, type DialogAnswer, type DialogDetails, type DialogTracker } from "./dialogs.ts";

const WRAP_FAILED = Symbol.for("pi-setup.remote-control.terminal-dialogs-failed.v1");
const runState = globalThis as typeof globalThis & { [WRAP_FAILED]?: true };
const METHODS = ["select", "confirm", "input", "editor"] as const;

function terminalExpiry(timeout?: number): number | undefined {
	// Pi 1.8.0's CountdownTimer counts ceil(timeout / 1000) one-second ticks.
	if (!(timeout && timeout > 0)) return;
	const expiresAt = Date.now() + Math.ceil(timeout / 1000) * 1000;
	return Number.isSafeInteger(expiresAt) ? expiresAt : undefined;
}

/** In pi 1.8.0 ctx.ui is the shared runner object. Wrap its already event-tracked methods, not the host. */
export function wrapTerminalDialogs(
	version: string,
	getUI: () => ExtensionUIContext,
	dialogs: DialogTracker,
	ownPanelOpen: () => boolean,
	warn: () => void,
): (() => void) | undefined {
	if (version !== "1.8.0" || runState[WRAP_FAILED]) return;
	let restore: (() => void) | undefined;
	try {
		const ui = getUI();
		const originals = Object.fromEntries(METHODS.map(method => {
			const descriptor = Object.getOwnPropertyDescriptor(ui, method);
			if (!descriptor?.writable || typeof descriptor.value !== "function") throw new Error("dialog method is not writable");
			return [method, descriptor.value];
		})) as Pick<ExtensionUIContext, typeof METHODS[number]>;
		const open = new Set<() => void>();
		let active = true;
		const track = (details: DialogDetails, expiresAt: number | undefined, answer?: (answer: DialogAnswer) => void) => {
			const untrack = dialogs.open(details, expiresAt, answer);
			const close = () => { open.delete(close); untrack?.(); };
			open.add(close);
			return close;
		};
		const offer = <T>(data: unknown, opts: ExtensionUIDialogOptions | undefined, run: (opts?: ExtensionUIDialogOptions) => Promise<T>, result: (answer: DialogAnswer) => T): Promise<T> => {
			const details = active && !ownPanelOpen() && !opts?.signal?.aborted ? dialogDetails(data) : undefined;
			if (!details) return run(opts);
			const controller = new AbortController();
			const caller = opts?.signal;
			const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
			let chosen: DialogAnswer | undefined;
			const local = run({ ...opts, signal });
			const close = track(details, terminalExpiry(opts?.timeout), answer => {
				chosen = answer;
				controller.abort(); // Pi disposes the component and restores focus in its native abort path.
			});
			caller?.addEventListener("abort", close, { once: true });
			return local.then(value => chosen ? result(chosen) : value).finally(() => {
				caller?.removeEventListener("abort", close);
				close();
			});
		};
		const textResult = (answer: DialogAnswer) => "value" in answer ? answer.value : undefined;
		const wrappers: typeof originals = {
			select: (title, options, opts) => offer({ method: "select", title, options }, opts, localOpts => originals.select.call(ui, title, options, localOpts), textResult),
			confirm: (title, message, opts) => offer({ method: "confirm", title, message }, opts, options => originals.confirm.call(ui, title, message, options), answer => "confirmed" in answer && answer.confirmed),
			input: (title, placeholder, opts) => offer({ method: "input", title, placeholder }, opts, options => originals.input.call(ui, title, placeholder, options), textResult),
			editor: (title, prefill) => {
				const details = active && !ownPanelOpen() ? dialogDetails({ method: "editor", title, prefill }) : undefined;
				const local = originals.editor.call(ui, title, prefill);
				return details ? local.finally(track(details, undefined)) : local;
			},
		};
		restore = () => {
			active = false;
			for (const close of open) close();
			for (const method of METHODS) {
				if (ui[method] === wrappers[method]) Object.defineProperty(ui, method, { value: originals[method] });
			}
		};
		for (const method of METHODS) Object.defineProperty(ui, method, { value: wrappers[method] });
		return restore;
	} catch {
		runState[WRAP_FAILED] = true;
		try { restore?.(); } catch {}
		warn();
	}
}
