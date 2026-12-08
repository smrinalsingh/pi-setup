// TEST ONLY: a second extension that test/remote-control/e2e.mjs loads next to the package (pi -e <repo>
// -e <this file>). It gives the e2e an extension command with a visible effect and deterministic compactions.
//
//   /rc-probe [args]            notifies "rc-probe ran: <args>"
//   compact "rc-probe-slow"     compaction takes 2 s and uses a fixed summary (no model call)
//   compact "rc-probe-fail"     compaction fails after it has started
//   /rc-probe slow-tree <ms>    session_before_tree and session_before_fork wait <ms> (0: off)
//   /rc-probe prompt-runs       from now on each run's system prompt has an `rc_probe` section naming the run, so pi
//                               writes a system message entry (one changed section) before every later prompt
export default function (pi: any) {
	const ownerPrompts: unknown[] = [];
	let slowTreeMs = 0;
	/** The next run's number in the `rc_probe` prompt section; 0 while off. */
	let promptRun = 0;
	pi.on("before_agent_start", (event: any) => {
		if (promptRun > 0) event.systemPromptOptions.sections.rc_probe = `run ${promptRun++}`;
	});
	const slowTree = async () => {
		if (slowTreeMs > 0) await new Promise((r) => setTimeout(r, slowTreeMs));
	};
	pi.on("session_before_tree", slowTree);
	pi.on("session_before_fork", slowTree);
	pi.events.on("remote-control:owner-prompt", (event: unknown) => ownerPrompts.push(event));
	pi.registerCommand("rc-probe", {
		description: "Pi Remote e2e probe",
		handler: async (args: string, ctx: any) => {
			if (args === "take-owner-prompts") return ctx.ui.notify(JSON.stringify(ownerPrompts.splice(0)), "info");
			if (args === "reload") return ctx.reload();
			if (args === "file-tools" || args === "disable-read" || args === "toggle-send-file") {
				const active: string[] = pi.getActiveTools();
				if (args === "disable-read") pi.setActiveTools(active.filter(name => name !== "read"));
				if (args === "toggle-send-file") pi.setActiveTools(active.includes("send_file") ? active.filter(name => name !== "send_file") : [...active, "send_file"]);
				return ctx.ui.notify(JSON.stringify({ active: pi.getActiveTools().sort(), registered: pi.getAllTools().some((t: any) => t.name === "send_file") }), "info");
			}
			if (args.startsWith("slow-tree ")) {
				slowTreeMs = Number(args.slice("slow-tree ".length)) || 0;
				return ctx.ui.notify(`slow-tree ${slowTreeMs}`, "info");
			}
			if (args === "prompt-runs") {
				promptRun ||= 1;
				return ctx.ui.notify("prompt-runs on", "info");
			}
			if (args === "self-message") return pi.sendUserMessage("/rc-probe self-generated", { expandPromptTemplates: true });
			ctx.ui.notify(`rc-probe ran: ${args}`, "info");
		},
	});

	pi.on("session_before_compact", async (event: any) => {
		if (event.customInstructions === "rc-probe-slow") {
			await new Promise((r) => setTimeout(r, 2000));
			const p = event.preparation;
			return { compaction: { summary: "probe summary", firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore } };
		}
		if (event.customInstructions === "rc-probe-fail") {
			// pi reads `summary` inside its try block, so this is a failure after session_before_compact.
			return {
				compaction: {
					get summary(): string {
						throw new Error("probe compaction failure");
					},
				},
			};
		}
		return undefined;
	});
}
