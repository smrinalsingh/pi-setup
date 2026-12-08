import { appendFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function slowCompaction(pi: ExtensionAPI) {
	pi.on("session_before_compact", async ({ customInstructions, signal }) => {
		const file = process.env.IDLE_COMPACT_E2E_METRICS;
		if (!file || !customInstructions?.startsWith("idle-compact:")) return;
		const metric = (type: string) => appendFileSync(file, JSON.stringify({ type }) + "\n");
		metric("slow-enter");
		try { await setTimeout(12_000, undefined, { signal }); }
		catch (error) { if (!signal.aborted) throw error; }
		metric(signal.aborted ? "slow-aborted" : "slow-ended");
	});
}
