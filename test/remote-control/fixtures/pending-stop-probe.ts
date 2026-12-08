import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";

export default function (pi: ExtensionAPI) {
	const log = (row: object) => appendFileSync(process.env.PENDING_STOP_PROBE!, JSON.stringify(row) + "\n");
	pi.on("session_start", (_e, ctx) => { log({ session: ctx.sessionManager.getSessionFile() }); });
	pi.on("input", (e) => {
		if (e.source !== "interactive") return;
		const count = e.text === "/pending-second unused" ? 5 : Number(e.text === "steer image" || e.text === "/pending-first unused");
		if (count) return {
			action: "transform",
			text: e.text,
			images: Array.from({ length: count }, () => ({ type: "image", mimeType: "image/png", data: process.env.PENDING_STOP_IMAGE! })),
		};
	});
	pi.on("agent_settled", (e, ctx) => { log({ settled: true, aborted: e.aborted, editor: ctx.ui.getEditorText() }); });
}
