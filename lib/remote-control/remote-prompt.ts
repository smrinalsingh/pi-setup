// What to do with a remote `prompt` command (DESIGN.md §6.3, §8.5). No pi imports.
import type { IdleCompactionEnd } from "../idle-compact/quiet.ts";
import { classifySlashPrompt, type CommandInfo, piCommandName, RUNS_WHILE_BUSY } from "./slash.ts";

export const COMPACTION_IN_PROGRESS = "compaction in progress, try again when it finishes";

export async function waitForQuietCompaction(finished: Promise<IdleCompactionEnd>, ownerPrompt: () => void, timeoutMs = 3_000): Promise<void> {
	ownerPrompt();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const end = await Promise.race([finished, new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(COMPACTION_IN_PROGRESS)), timeoutMs);
		})]);
		if (end === "closed") throw new Error("session is closing");
	} finally { clearTimeout(timer); }
}

export type PromptImage = { type: "image"; data: string; mimeType: string };
export type PromptContent = string | ({ type: "text"; text: string } | PromptImage)[];
export type SendOptions = { expandPromptTemplates: true; deliverAs?: "steer" | "followUp" };

export type RemotePromptInput = {
	/** The `cmd` frame as received; its fields are untrusted. */
	cmd: { text?: unknown; images?: unknown; mode?: unknown };
	idle: boolean;
	compacting: boolean;
	hasModel: boolean;
	/** `pi.getCommands()`. */
	commands: CommandInfo[];
};

export type RemotePromptDecision =
	| { kind: "compact"; instructions?: string }
	| { kind: "rename"; name: string }
	| { kind: "error"; error: string }
	| { kind: "send"; content: PromptContent; options: SendOptions };

export function decideRemotePrompt(input: RemotePromptInput): RemotePromptDecision {
	const { cmd } = input;
	const text = typeof cmd.text === "string" ? cmd.text : "";
	const images: PromptImage[] = (Array.isArray(cmd.images) ? cmd.images : [])
		.filter((i: any) => typeof i?.data === "string" && typeof i?.mimeType === "string")
		.map((i: any) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
	if (!text.trim() && !images.length) return { kind: "error", error: "empty prompt" };

	let command: CommandInfo | undefined;
	if (text.trimStart().startsWith("/")) {
		const action = classifySlashPrompt(text);
		if (action.kind === "compact") return action;
		if (action.kind === "rename") return action;
		if (action.kind === "reject") return { kind: "error", error: action.error };
		const name = piCommandName(text);
		command = name === undefined ? undefined : input.commands.find((c) => c.name === name);
		if (command && !input.idle && !RUNS_WHILE_BUSY[command.source]) {
			return { kind: "error", error: `/${command.name} can run once pi is idle` };
		}
	}
	// pi runs extension commands before it looks at compaction or the model; everything else needs both.
	// pi.sendUserMessage() is fire-and-forget (failures only surface as extension errors), so check first.
	if (command?.source !== "extension") {
		if (input.compacting) return { kind: "error", error: COMPACTION_IN_PROGRESS };
		if (!input.hasModel) return { kind: "error", error: "no model selected in this session" };
	}
	const content: PromptContent = images.length ? [{ type: "text", text }, ...images] : text;
	const options: SendOptions = { expandPromptTemplates: true };
	if (!input.idle) options.deliverAs = cmd.mode === "followUp" ? "followUp" : "steer";
	return { kind: "send", content, options };
}
