// Which terminal dialogs are reported to the hub as `waiting` (DESIGN.md §8.5): every `ui_prompt_start` /
// `ui_prompt_end` pair except the one for this extension's own `/rc settings` panel. No pi imports.

export type Waiting = { kind: string; title: string };

export class WaitingTracker {
	ownPanelOpen = false;
	/** The current prompt pair belongs to our panel; its end is swallowed too. */
	ignoring = false;

	/** Runs our own panel; prompts that start while it is open are not reported. */
	async ownPanel<T>(run: () => Promise<T>): Promise<T> {
		this.ownPanelOpen = true;
		try {
			return await run();
		} finally {
			this.ownPanelOpen = false;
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
