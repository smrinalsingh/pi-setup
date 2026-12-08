import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { backgroundableBash, userBashOperations } from "../lib/shells/bash.ts";
import { ctrlBTakesKey, isCtrlBPress } from "../lib/shells/focus.ts";
import { statusText } from "../lib/shells/jobs.ts";
import { clipText } from "../lib/shells/output.ts";
import { showShells } from "../lib/shells/overlay.ts";
import { shellRegistry, type Binding } from "../lib/shells/registry.ts";
import { registerShellTool } from "../lib/shells/tool.ts";
import { messageText } from "../lib/shells/wakes.ts";

const HINT_AFTER = 2000;

export default function shells(pi: ExtensionAPI, platform = process.platform) {
	if (platform === "win32") return;
	let binding: Binding | undefined, unsubscribe: (() => void) | undefined;
	let unsubscribeRemote: (() => void) | undefined;
	/** Model `bash` calls started at the top level (with a transcript block), until their execute takes the mark. */
	const topLevelBash = new Set<string>();
	const bash = backgroundableBash(pi, () => binding?.session, (toolCallId) => topLevelBash.delete(toolCallId));
	let ownsBash = false,
		toldBashOwner = false;
	let foregroundCleanup: (() => void) | undefined;
	/** The key and `/shells bg`: one notice when the limit keeps some commands in the foreground. */
	const backgroundAll = (ctx: ExtensionContext) => {
		const { moved, refused } = binding?.session.backgroundAll() ?? { moved: [], refused: [] };
		if (refused.length)
			ctx.ui.notify(
				`${refused[0]}. ${refused.length} foreground command${refused.length === 1 ? " stays" : "s stay"} attached.`,
				"warning",
			);
		return moved.length + refused.length > 0;
	};
	const foregroundKey = (ctx: ExtensionContext) => {
		let tui: unknown, hintTimer: ReturnType<typeof setTimeout> | undefined, hinted = false;
		// A widget factory is the documented way to a TUI handle; this one draws nothing.
		ctx.ui.setWidget("shell-bg", (t) => ((tui = t), { render: () => [], invalidate() {} }), { placement: "belowEditor" });
		const offKey = ctx.ui.onTerminalInput((data) => {
			if (!isCtrlBPress(data) || binding?.session.attachedSince() === undefined || !ctrlBTakesKey(tui)) return undefined;
			backgroundAll(ctx);
			return { consume: true };
		});
		const hint = () => {
			clearTimeout(hintTimer);
			const since = binding?.session.attachedSince();
			if (since === undefined) {
				if (hinted) ctx.ui.setStatus("shell-bg", undefined);
				hinted = false;
			} else if (!hinted) {
				const wait = since + HINT_AFTER - Date.now();
				if (wait > 0) hintTimer = setTimeout(hint, wait);
				else {
					hinted = true;
					ctx.ui.setStatus("shell-bg", "ctrl+b background");
				}
			}
		};
		const offHint = binding?.session.view.subscribe(hint);
		hint();
		return () => {
			offKey();
			offHint?.();
			clearTimeout(hintTimer);
			if (hinted) ctx.ui.setStatus("shell-bg", undefined);
			ctx.ui.setWidget("shell-bg", undefined);
		};
	};
	pi.on("session_start", (_event, ctx) => {
		if (process.env.PI_SUBAGENT_CHILD === "1" || (ctx.mode !== "rpc" && ctx.mode !== "tui")) return;
		binding = shellRegistry().acquire(ctx.sessionManager);
		const session = binding.session;
		const sessionId = ctx.sessionManager.getSessionId();
		pi.events.emit("shells:ready", { sessionId });
		unsubscribeRemote = pi.events.on("remote-control:owner-prompt", (event) => {
			if (event && typeof event === "object" && "sessionId" in event && event.sessionId === sessionId) binding?.ownerPrompt();
		});
		registerShellTool(pi, session);
		const owner = pi.getAllTools().find((t) => t.name === "bash");
		ownsBash = !owner || owner.sourceInfo.source === "builtin" || owner.description === bash.description;
		if (ownsBash) pi.registerTool(bash);
		else if (!toldBashOwner) {
			toldBashOwner = true;
			ctx.ui.notify("Another extension provides the bash tool; shells leaves it alone, so bash commands cannot be moved to the background.", "warning");
		}
		if (ownsBash && ctx.mode === "tui") foregroundCleanup = foregroundKey(ctx);
		let previous: string | undefined;
		const update = () => {
			const status = statusText(session.view.list());
			if (status !== previous) {
				previous = status;
				ctx.ui.setStatus("shells", status);
			}
		};
		unsubscribe = session.view.subscribe(update);
		update();
		binding.bind(
			(notices, triggerTurn, warning) => {
				const title = (warning ? "Wake budget used · " : "") + notices.map((n) => n.title).join(" · ");
				pi.sendMessage(
					{ customType: "shell-event", content: messageText(notices, warning), details: { title: clipText(title, 200) }, display: true },
					{ triggerTurn },
				);
			},
			() => ctx.isIdle(),
		);
	});
	pi.on("session_shutdown", async (e, ctx) => {
		if (!binding) return;
		const old = binding;
		// Pi runs shutdown hooks serially and exposes no earlier committed-shutdown flag.
		old.bind();
		binding = undefined;
		unsubscribeRemote?.();
		unsubscribeRemote = undefined;
		unsubscribe?.();
		unsubscribe = undefined;
		foregroundCleanup?.();
		foregroundCleanup = undefined;
		const manager = ctx.sessionManager;
		try {
			if (statusText(old.session.view.list())) ctx.ui.setStatus("shells", undefined);
		} finally {
			await shellRegistry().release(manager, old, e.reason === "reload");
		}
	});
	pi.on("user_bash", (event) => {
		if (binding && ownsBash) return { operations: userBashOperations(pi, binding.session, event) };
	});
	// Same rule as remote-control's transcript: a call another tool made (codemode) has a parentToolCallId.
	pi.on("tool_execution_start", (e) => {
		if (e.toolName === "bash" && !e.parentToolCallId) topLevelBash.add(e.toolCallId);
	});
	pi.on("tool_execution_end", (e) => {
		topLevelBash.delete(e.toolCallId);
	});
	pi.on("input", (e) => {
		if (e.source === "interactive" || e.source === "rpc") binding?.ownerPrompt();
	});
	pi.on("agent_start", () => {
		binding?.agentStart();
	});
	pi.on("agent_end", (_e, ctx) => {
		binding?.agentEnd(!!ctx.signal?.aborted);
	});
	pi.on("agent_settled", (e) => {
		binding?.agentSettled(e.aborted);
	});
	pi.on("session_before_compact", () => {
		binding?.compact(true);
	});
	pi.on("session_compact", () => {
		binding?.compact(false);
	});
	pi.on("session_compact_failed", () => {
		binding?.compact(false);
	});
	pi.registerCommand("shells", {
		description: "List this session's background commands and monitors; /shells bg moves running foreground commands there",
		handler: async (args, ctx) => {
			if (args.trim() === "bg") {
				if (!ownsBash || !backgroundAll(ctx)) ctx.ui.notify("No foreground command to move to the background.");
			} else if (binding) await showShells(binding.session.view, ctx);
			else if (ctx.mode === "print") process.stdout.write("No shells.\n");
			else if (ctx.mode === "json")
				process.stderr.write("No shells.\n"); // preserve the JSONL stream
			else ctx.ui.notify("No shells.");
		},
	});
	pi.registerMessageRenderer<{ title: string }>("shell-event", (msg, { expanded }, theme) =>
		expanded
			? new Text(String(msg.content), 0, 0)
			: new TruncatedText(theme.fg("muted", msg.details?.title || "Shell event"), 0, 0),
	);
}
