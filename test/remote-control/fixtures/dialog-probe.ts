// Loaded only from the dialog proof's scratch configuration.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const log = (record: object) => appendFileSync(process.env.PI_DIALOG_PROBE_LOG!, JSON.stringify(record) + "\n");
	let releasePromptStart: (() => void) | undefined;
	pi.on("ui_prompt_start", async e => {
		log(e);
		if (e.title === "Early hosted dialog") await new Promise<void>(resolve => { releasePromptStart = resolve; });
	});
	pi.on("ui_prompt_end", e => { log(e); });
	pi.registerCommand("dialog-proof", {
		description: "Open throwaway proof dialogs without a model",
		handler: async (args, c) => {
			const mode = args.trim();
			let result: unknown;
			switch (mode) {
				case "early":
					try { result = await c.ui.input("Early hosted dialog"); }
					finally { releasePromptStart?.(); }
					break;
				case "reload pending":
					result = await Promise.all([c.ui.input("Pending input across reload"), c.ui.confirm("Pending confirm across reload", "Confirm?")]);
					break;
				case "reload now":
					await c.reload();
					break;
				case "stack":
					result = await Promise.all([c.ui.select("Oldest", ["one", "two"]), c.ui.confirm("Second", "Choose yes or no")]);
					break;
				case "timed":
					result = await c.ui.input("Expires", "unused", { timeout: 1000 });
					break;
				case "large":
					result = await c.ui.select("Offline dialog", Array.from({ length: 100 }, (_, i) => `${i}:` + "🌲".repeat(496)));
					break;
				default:
					result = await c.ui.select(mode, ["terminal choice", "panel choice"]);
			}
			log({ mode, result: result ?? null });
		},
	});
}
