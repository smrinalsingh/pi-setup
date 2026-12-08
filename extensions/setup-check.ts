/**
 * pi-setup drift check.
 *
 * On session start, compares this machine against config/setup.json (packages, legacy
 * duplicates, Hermes config). If something is off, it shows one warning saying to
 * re-run bootstrap.mjs. Package code updates themselves are announced
 * by pi's own "Package Updates Available" banner. This only covers what a package update
 * can't change (settings.json and other machine-local files).
 *
 * /pi-setup shows the full check result.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore plain ESM helper shared with bootstrap.mjs
import { agentDir, check, formatBootstrapCommand } from "../lib/setup.mjs";

// @ts-ignore shared with the pi-rc CLI; checks a live process identity, not merely an old pid file.
import { staleDaemonWarning } from "../lib/remote-daemon/status.mjs";

const bootstrap = join(dirname(fileURLToPath(import.meta.url)), "..", "bootstrap.mjs");

export default function (pi: ExtensionAPI) {
	const bootstrapCommand = formatBootstrapCommand(bootstrap);
	const run = (): string[] => {
		try {
			return check();
		} catch (err) {
			return [`check failed: ${(err as Error).message}`];
		}
	};

	let warned: string | undefined;
	pi.on("session_start", async (_event, ctx) => {
		const warning = process.platform === "linux" ? staleDaemonWarning(agentDir()) : undefined;
		if (warning && warning !== warned) ctx.ui.notify(warning, "warning");
		warned = warning;
		const issues = run();
		if (issues.length) ctx.ui.notify(`pi-setup: ${issues.length} item(s) out of sync. Run /pi-setup, or: ${bootstrapCommand}`, "warning");
	});

	pi.registerCommand("pi-setup", {
		description: "Check this machine against the pi-setup repo config",
		handler: async (_args, ctx) => {
			const issues = run();
			ctx.ui.notify(
				issues.length ? `pi-setup out of sync:\n${issues.map((i) => `  ✗ ${i}`).join("\n")}\nFix: ${bootstrapCommand}` : "pi-setup: in sync ✓",
				issues.length ? "warning" : "info",
			);
		},
	});
}
