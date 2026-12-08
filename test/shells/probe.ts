// Test-only provider/commands for deterministic timing through the real pi agent loop, not a fake ExtensionAPI.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { ShellRegistry, SHELLS_KEY } from "../../lib/shells/registry.ts";
import { ShellSession } from "../../lib/shells/runner.ts";
import { clock } from "../../lib/shells/wakes.ts";
import { commands, foreground } from "./fixture-commands.mjs";

export default function (pi: any) {
	const root = process.env.SHELLS_TEST_ROOT;
	if (
		!root ||
		process.env.PI_CODING_AGENT_DIR !== join(root, "agent") ||
		process.env.PI_SUBAGENTS_TEMP_ROOT !== join(root, "subroot")
	)
		throw Error("Needs shells test sandbox");
	const record = (event: object) => appendFileSync(join(root, "events"), JSON.stringify(event) + "\n");
	// Injection stays entirely in the fixture. Production has no flag/env override for wake limits.
	(globalThis as any)[SHELLS_KEY] ??= new ShellRegistry(
		clock,
		(ids) => new ShellSession(clock, { gather: 100, spacing: 450, messages: 2 }, undefined, ids),
		1500,
		2, // automatic turns per owner prompt
	);
	pi.on("tool_call", (e: any) => {
		if (e.toolName === "read" && e.input.path === "sample.txt") return;
		if (e.toolName === "bash" && Object.values(foreground).includes(e.input.command)) return;
		if (
			e.toolName !== "shell_job" ||
			(e.input.action === "start" &&
				(!Object.values(commands).includes(e.input.command) || (e.input.cwd && e.input.cwd !== "missing-directory")))
		)
			return { block: true, reason: "shells fixture only permits its harmless test commands" };
	});
	pi.registerCommand("probe-reload", {
		description: "Reload test resources",
		handler: async (_a: any, c: any) => {
			await c.reload();
		},
	});
	pi.registerCommand("probe-extension-prompt", {
		description: "An extension-origin user message, not the owner",
		handler: async (args: string) => {
			pi.sendUserMessage(args || "fixture extension prompt");
		},
	});
	pi.registerCommand("probe-remote", {
		description: "Fixture for an attributed remote prompt",
		handler: async (args: string, c: any) => {
			pi.events.emit("remote-control:owner-prompt", { sessionId: args || c.sessionManager.getSessionId() });
			pi.sendUserMessage("fixture remote prompt");
		},
	});
	pi.registerCommand("probe-completion", {
		description: "A custom wake like a subagent completion",
		handler: () => pi.sendMessage({ customType: "subagent-notify", content: "fixture completion", display: true }, { triggerTurn: true }),
	});
	pi.registerCommand("probe-tools", {
		description: "Write tool inventory",
		handler: async () => {
			writeFileSync(join(root, "tools"), JSON.stringify(pi.getAllTools().map((t: any) => t.name)));
			const bash = pi.getAllTools().find((t: any) => t.name === "bash");
			writeFileSync(join(root, "bash-tool"), JSON.stringify({ source: bash?.sourceInfo?.source, description: bash?.description }));
		},
	});
	pi.registerCommand("probe-agents", {
		description: "Refresh fixture fleet",
		handler: async () => {
			pi.events.emit("subagent:jobs-changed", {});
		},
	});
	pi.registerCommand("subagents-fleet", {
		description: "Fixture fleet view",
		handler: async (_: any, c: any) => {
			c.ui.notify("FIXTURE FLEET VIEW");
		},
	});
	pi.events.on("subagents:rpc:v1:request", (r: any) =>
		pi.events.emit(`subagents:rpc:v1:reply:${r.requestId}`, {
			success: true,
			data: { fleet: { totalActive: Number(readFileSync(join(root, "agents"), "utf8")) } },
		}),
	);
	// Returns nothing, like remote-control's handler: a later handler (shells) must still answer.
	pi.on("user_bash", (e: any) => {
		record({ event: "user_bash", command: e.command });
	});
	pi.on("before_agent_start", (e: any) => {
		record({ event: "before", type: e.messageType });
	});
	pi.events.on("shells:ready", (payload: unknown) => record({ event: "shells:ready", payload }));
	let unsubscribe: (() => void) | undefined;
	pi.on("session_start", (e: any, c: any) => {
		record({ event: "start", mode: c.mode, reason: e.reason, file: c.sessionManager.getSessionFile() });
		if (c.mode === "tui") {
			const view = (globalThis as any)[SHELLS_KEY]?.get(c.sessionManager);
			unsubscribe = view?.subscribe(() => {
				if (view.list().some((j: any) => j.name === "esc-held" && j.state === "exited")) {
					record({ event: "esc-job-ended" });
					unsubscribe?.();
				}
			});
		}
	});
	pi.on("session_shutdown", async (e: any) => {
		unsubscribe?.();
		unsubscribe = undefined;
		if (e.reason === "reload" && existsSync(join(root, "slow-reload"))) {
			record({ event: "outgoing" });
			await delay(400);
		}
	});
	pi.on("session_before_switch", () => (existsSync(join(root, "veto")) ? { cancel: true } : undefined));
	pi.on("session_before_compact", async (e: any) => {
		if (!["shell-test", "shell-test-cancel"].includes(e.customInstructions)) return;
		record({ event: "compacting" });
		await delay(650);
		if (e.customInstructions === "shell-test-cancel") return { cancel: true };
		return {
			compaction: {
				summary: "fixture summary",
				firstKeptEntryId: e.preparation.firstKeptEntryId,
				tokensBefore: e.preparation.tokensBefore,
			},
		};
	});
	let restarts = 0;
	pi.registerProvider("shell-fixture", {
		baseUrl: "http://127.0.0.1",
		apiKey: "fixture",
		api: "shell-fixture-api",
		models: [
			{
				id: "script",
				name: "Shells test script",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100000,
				maxTokens: 100,
			},
		],
		streamSimple(model: any, ctx: any, opts: any) {
			const stream = createAssistantMessageEventStream(),
				last = ctx.messages.at(-1);
			const text =
				(typeof last?.content === "string" ? last.content : last?.content?.find((v: any) => v.type === "text")?.text) ?? "";
			const msg: any = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				content: [],
				stopReason: "stop",
				timestamp: Date.now(),
				usage: {
					input: 20,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 21,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			void (async () => {
				try {
					stream.push({ type: "start", partial: msg });
					if (last?.role === "user" && text === "hold turn") {
						record({ event: "holding" });
						for (let i = 0; i < 1500 && !existsSync(join(root, "cwd", "turn-release")); i++)
							await delay(20, undefined, { signal: opts.signal });
					}
					const restart = text.includes("budget-retry (") && text.includes("exited (1)") && restarts < 4;
					if (
						last?.role === "user" &&
						(restart || text.startsWith("job ") || text.startsWith("bash ") || text === "start tui" || text === "read tui" || text === "stock read")
					) {
						if (restart) restarts++; // fixture fuse, even against the unfixed implementation
						const args = restart ? { action: "start", command: commands.retry, name: "budget-retry" } :
							text === "start tui"
								? { action: "start", command: commands.tui, name: "demo", wake: "none" }
								: text === "read tui"
									? { action: "read", id: "s1" }
									: text === "stock read"
										? { path: "sample.txt" }
										: JSON.parse(text.slice(text.indexOf(" ") + 1));
						const call = {
							type: "toolCall" as const,
							id: randomUUID(),
							name: text === "stock read" ? "read" : text.startsWith("bash ") ? "bash" : "shell_job",
							arguments: args,
						};
						msg.content = [call];
						msg.stopReason = "toolUse";
						stream.push({ type: "toolcall_start", contentIndex: 0, partial: msg });
						stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: msg });
					} else {
						msg.content = [{ type: "text", text: "ok" }];
						stream.push({ type: "text_start", contentIndex: 0, partial: msg });
						stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: msg });
						stream.push({ type: "text_end", contentIndex: 0, content: "ok", partial: msg });
					}
					stream.push({ type: "done", reason: msg.stopReason, message: msg });
				} catch (e) {
					msg.stopReason = opts.signal?.aborted ? "aborted" : "error";
					msg.errorMessage = String(e);
					stream.push({ type: "error", reason: msg.stopReason, error: msg });
				}
				stream.end();
			})();
			return stream;
		},
	});
}
