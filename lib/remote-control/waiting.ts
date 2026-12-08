// Which terminal dialogs are reported to the hub as `waiting` (DESIGN.md §8.5): every `ui_prompt_start` /
// `ui_prompt_end` pair except the one for this extension's own `/rc settings` panel. No pi imports.

export type Waiting = { kind: string; title: string };

// Two copies of /rc can run against the same pi UI. Neither may offer the other's own dialogs.
const OWN_PANELS = Symbol.for("pi-setup.remote-control.own-panels.v1");
const runState = globalThis as typeof globalThis & { [OWN_PANELS]?: number };

export class WaitingTracker {
	get ownPanelOpen() { return (runState[OWN_PANELS] ?? 0) > 0; }
	/** The current prompt pair belongs to our panel; its end is swallowed too. */
	ignoring = false;

	/** Runs our own panel; prompts that start while it is open are not reported. */
	async ownPanel<T>(run: () => Promise<T>): Promise<T> {
		runState[OWN_PANELS] = (runState[OWN_PANELS] ?? 0) + 1;
		try {
			return await run();
		} finally {
			if (--runState[OWN_PANELS]! === 0) delete runState[OWN_PANELS];
		}
	}

	/** `ui_prompt_start`: the `waiting` value to report, or undefined when this prompt is not reported. */
	start(kind: string, title: string | undefined): Waiting | undefined {
		// pi reports only the outermost dialog, and the panel is a `custom` one.
		if (this.ownPanelOpen && kind === "custom") {
			this.ignoring = true;
			return undefined;
		}
		return { kind, title: title ?? "" };
	}

	/** `ui_prompt_end`: true when the end is reported (the matching start was). */
	end(): boolean {
		if (!this.ignoring) return true;
		this.ignoring = false;
		return false;
	}
}
