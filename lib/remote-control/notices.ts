import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

export type NoticeLevel = "info" | "warning" | "error";

export const NOTICE_MAX = 8000;

/** Keeps lines and tabs; drops ANSI escapes and other control/format characters. */
export function cleanNotice(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r\n?/g, "\n")
		.replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "").trim().slice(0, NOTICE_MAX);
}

const WRAP_FAILED = Symbol.for("pi-setup.remote-control.notices-failed.v1");
const runState = globalThis as typeof globalThis & { [WRAP_FAILED]?: true };

/**
 * §25: mirror every `ctx.ui.notify` (any extension's) to the panel. In pi 1.8.0 ctx.ui is the shared runner object
 * in both the terminal and RPC modes, so one wrap sees them all; pi still shows the notice as before.
 */
export function wrapNotices(version: string, getUI: () => ExtensionUIContext,
	onNotice: (level: NoticeLevel, text: string) => void): (() => void) | undefined {
	if (version !== "1.8.0" || runState[WRAP_FAILED]) return;
	try {
		const ui = getUI();
		const descriptor = Object.getOwnPropertyDescriptor(ui, "notify");
		if (!descriptor?.writable || typeof descriptor.value !== "function") throw new Error("notify is not writable");
		const original = descriptor.value as ExtensionUIContext["notify"];
		let active = true;
		const wrapper: ExtensionUIContext["notify"] = function (message, type) {
			const result = original.call(ui, message, type);
			if (active && typeof message === "string" && message.trim()) {
				try { onNotice(type === "warning" || type === "error" ? type : "info", message); } catch {}
			}
			return result;
		};
		Object.defineProperty(ui, "notify", { value: wrapper });
		return () => {
			active = false;
			if (ui.notify === wrapper) Object.defineProperty(ui, "notify", { value: original });
		};
	} catch {
		runState[WRAP_FAILED] = true;
	}
}
