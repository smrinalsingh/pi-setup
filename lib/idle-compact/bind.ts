import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { allowedMode, type Clock, IdleCompactor } from "./idle-compactor.ts";
import { IDLE_COMPACTION_STATE } from "./state.ts";
import { formatTokens, IDLE_COMPACTION_COMMITTED } from "./quiet.ts";
import { commandCompletions, loadSettings, parseCommand, saveSettings, tokenFloor } from "./settings.ts";
import { isTerminalPresenceInput } from "../remote-control/presence.ts";

export function bindIdleCompact(pi: ExtensionAPI, configFile: string, clock: Clock, subagentChild: boolean) {
	let compactor: IdleCompactor | undefined;
	let cancelledNativeId: string | undefined;
	let offKey: (() => void) | undefined, offRemote: (() => void) | undefined;
	const input = () => compactor?.ownerActivity();
	const disarmForInput = () => compactor?.disarm("cancelled by your input");
	const turn = () => compactor?.disarm("another turn started");
	const session = () => compactor?.disarm("cancelled by a session change");
	const customMessage = () => compactor?.disarm("a custom message was delivered");
	const close = () => {
		cancelledNativeId = compactor?.close() ?? cancelledNativeId;
		compactor = undefined;
		offKey?.();
		offRemote?.();
		offKey = offRemote = undefined;
	};

	pi.on("session_start", (_e, ctx) => {
		close();
		if (!allowedMode(ctx.mode, subagentChild)) return;
		const sessionId = ctx.sessionManager.getSessionId();
		compactor = new IdleCompactor(ctx, loadSettings(configFile), clock, () => pi.getSettings(), (requestId, text) => {
			pi.events.emit(IDLE_COMPACTION_COMMITTED, { requestId, sessionId, text });
		}, state => pi.events.emit(IDLE_COMPACTION_STATE, { sessionId, state }));
		if (ctx.mode === "tui") offKey = ctx.ui.onTerminalInput(data => {
			if (data === "\x1b" || isTerminalPresenceInput(data)) input();
		});
		offRemote = pi.events.on("remote-control:owner-prompt", event => {
			if (event && typeof event === "object" && "sessionId" in event && event.sessionId === sessionId) input();
		});
	});
	pi.on("before_provider_request", ({ payload }, ctx) => { compactor?.captureRequest(payload, ctx); });
	pi.on("message_start", ({ message }) => { if (message.role === "custom") customMessage(); });
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role === "assistant") compactor?.responseEnded(message, ctx);
		else if (message.role === "custom") customMessage();
	});
	pi.on("agent_settled", ({ aborted }, ctx) => { compactor?.settled(ctx, aborted); });
	pi.on("input", input);
	pi.on("before_agent_start", turn);
	pi.on("agent_start", turn);
	pi.on("turn_start", turn);
	pi.on("user_bash", disarmForInput);
	pi.on("model_select", () => compactor?.modelChanged());
	pi.on("thinking_level_select", disarmForInput);
	pi.on("session_before_tree", session);
	pi.on("session_tree", session);
	pi.on("session_before_switch", session);
	pi.on("session_before_fork", session);
	pi.on("ui_prompt_start", () => compactor?.dialog(true));
	pi.on("ui_prompt_end", () => compactor?.dialog(false));
	pi.on("session_before_compact", (event, ctx) => {
		// Teardown releases the panel marker even if pi has not yet reached this hook.
		if (cancelledNativeId && event.customInstructions === cancelledNativeId) return { cancel: true };
		return compactor?.beforeCompact(event, ctx);
	});
	pi.on("session_compact", () => compactor?.compactionEnded());
	pi.on("session_compact_failed", () => compactor?.compactionEnded());
	pi.on("session_shutdown", close);

	pi.registerCommand("idle-compact", {
		description: "Show idle prompt-cache compaction status, or set on, off or min <tokens>",
		getArgumentCompletions: (prefix: string) => commandCompletions(prefix),
		async handler(args, ctx) {
			if (!compactor) return ctx.ui.notify("Idle compaction is not available in this session.", "info");
			const command = parseCommand(args);
			if (command === "invalid") return ctx.ui.notify("Use /idle-compact [on|off|min <50000–1000000>].", "warning");
			if (command !== "status") {
				const settings = { ...compactor.settings, ...command };
				try { saveSettings(configFile, settings); }
				catch { return ctx.ui.notify("Could not save idle compaction settings.", "warning"); }
				compactor.settings = settings;
				compactor.disarm("idle compaction settings changed");
			}
			const { settings, mutedReason, deadline, latest, lastResult } = compactor;
			const blocked = compactor.modelBlocked(ctx.model);
			const state = mutedReason ? `off for this session (${mutedReason})` :
				blocked ? `off for this model until restart (${blocked})` : settings.enabled ? "on" : "off";
			const floor = tokenFloor(settings, ctx.model?.contextWindow);
			const time = (ms: number) => new Date(ms).toLocaleTimeString();
			const timer = (deadline === undefined ? "no timer" : `timer set for ${time(deadline)}`) +
				(latest === undefined ? "" : `; dispatch deadline ${time(latest)}`);
			const cache = lastResult?.cacheRatio === undefined ? "" : ` (${(lastResult.cacheRatio * 100).toFixed(1)}% cache read)`;
			const detail = lastResult?.state === "committed" ? ` ${formatTokens(lastResult.before)} → ${formatTokens(lastResult.after)} tokens` :
				lastResult ? `: ${lastResult.reason}` : "";
			ctx.ui.notify(`Idle compaction: ${state}; floor ${floor.toLocaleString()} tokens; ${timer}. Last result: ${lastResult?.state ?? "none"}${detail}${cache}.`, "info");
		},
	});
}
