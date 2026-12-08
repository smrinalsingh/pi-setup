import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

/** Ctrl+B pressed (raw ^B, CSI-u, tmux's forwarded press). Pi asks Kitty for key releases too, and input
 * listeners run before pi filters them out, so a release report is never a press. */
export function isCtrlBPress(data: string): boolean {
	return !isKeyRelease(data) && matchesKey(data, "ctrl+b");
}

/**
 * Whether Ctrl+B may be taken for the hand-over: only while pi's prompt editor has the focus, so an
 * overlay or dialog keeps the key. Pi documents no focus query and gives an extension no handle to its
 * prompt editor, so identity cannot be checked. pi-tui's TUI class has a public `getFocusedComponent()` and
 * `hasOverlay()` (not on the `TUI` interface a widget factory receives); the key is taken only when no
 * overlay is visible and the focused component has the prompt editor's shape, as pi-droid-ui and
 * pi-subagents recognise it. Read only. An editor-shaped component an extension shows inline (not as an
 * overlay) still passes. If a later pi-tui drops `getFocusedComponent`, only overlays are checked, so the
 * key keeps working.
 */
export function ctrlBTakesKey(tui: unknown): boolean {
	if (!tui || typeof tui !== "object") return false;
	const t = tui as { getFocusedComponent?: () => unknown; hasOverlay?: () => boolean };
	if (typeof t.hasOverlay !== "function" || t.hasOverlay() !== false) return false;
	if (typeof t.getFocusedComponent !== "function") return true;
	const focused = t.getFocusedComponent() as Record<string, unknown> | null | undefined;
	return (
		!!focused &&
		typeof focused.render === "function" &&
		typeof focused.handleInput === "function" &&
		typeof focused.getText === "function" &&
		typeof focused.setText === "function"
	);
}
