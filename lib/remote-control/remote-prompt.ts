// What to do with a remote `prompt` command (DESIGN.md §6.3, §8.5). No pi imports.
import type { IdleCompactionEnd } from "../idle-compact/quiet.ts";
import { classifySlashPrompt, type CommandInfo, piCommandName, RUNS_WHILE_BUSY } from "./slash.ts";

export const COMPACTION_IN_PROGRESS = "compaction in progress, try again when it finishes";
export const HOSTED_PROMPT = "hosted-prompt";
const HOSTED_PROMPT_HELLO_MS = 500;

type PromptChannel = Pick<NodeJS.Process, "connected" | "send" | "on" | "off">;

export class HostedPromptClient {
	supported = false;
	private nextId = 0;
	private pending = new Map<number, { finish: (error?: Error) => void; beforeDispatch?: () => void; onDiscard?: () => void }>();
	private discards = new Map<number, () => void>();
	private finishHello?: () => void;

	private channel: PromptChannel;

	constructor(channel: PromptChannel) { this.channel = channel; }

	get admitting(): boolean { return this.pending.size > 0; }

	connect(): Promise<void> {
		return new Promise(resolve => {
			const timer = setTimeout(() => this.finishHello?.(), HOSTED_PROMPT_HELLO_MS);
			this.finishHello = () => {
				clearTimeout(timer);
				this.finishHello = undefined;
				resolve();
			};
			this.channel.on("message", this.receive);
			this.channel.on("disconnect", this.close);
			this.send({ t: HOSTED_PROMPT, op: "hello" }, () => this.close());
		});
	}

	close = (): void => {
		this.channel.off("message", this.receive);
		this.channel.off("disconnect", this.close);
		this.finishHello?.();
		this.discards.clear();
		for (const { finish } of this.pending.values()) finish(new Error("session is closing"));
	};

	submit(content: PromptContent, streamingBehavior?: "steer" | "followUp", beforeDispatch?: () => void, onDiscard?: () => void): Promise<void> {
		const message = typeof content === "string" ? content : content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
		const images = typeof content === "string" ? undefined : content.filter(part => part.type === "image");
		const id = ++this.nextId;
		return new Promise((resolve, reject) => {
			const finish = (error?: Error) => {
				this.pending.delete(id);
				if (error) reject(error);
				else resolve();
			};
			this.pending.set(id, { finish, beforeDispatch, onDiscard });
			this.send({ t: HOSTED_PROMPT, op: "submit", id, message, images, streamingBehavior, observeDisposition: !!onDiscard }, () => finish(new Error("session is closing")));
		});
	}

	private receive = (message: unknown): void => {
		const r = message as { t?: unknown; op?: unknown; id?: unknown; error?: unknown } | null;
		if (r?.t !== HOSTED_PROMPT) return;
		if (r.op === "ready") {
			this.supported = true;
			this.finishHello?.();
		} else if (r.op === "disposition" && typeof r.id === "number") {
			const discard = this.discards.get(r.id);
			this.discards.delete(r.id);
			if (r.error === "discarded") discard?.();
		} else if (r.op === "reply" && typeof r.id === "number") {
			const pending = this.pending.get(r.id);
			if (!pending) return;
			const { finish, beforeDispatch, onDiscard } = pending;
			if (typeof r.error === "string") return finish(new Error(r.error));
			try { beforeDispatch?.(); } catch (error) {
				this.send({ t: HOSTED_PROMPT, op: "discard", id: r.id }, () => {});
				return finish(error instanceof Error ? error : new Error(String(error)));
			}
			// Resolve admission in this turn so the panel reply can run before Pi reads the prompt.
			// A slash handler can shut down the agent socket as soon as the prompt is dispatched.
			const id = r.id;
			if (onDiscard) this.discards.set(id, onDiscard);
			this.send({ t: HOSTED_PROMPT, op: "dispatch", id }, () => {
				this.discards.delete(id);
				finish(new Error("session is closing"));
			});
			finish();
		}
	};

	private send(frame: object, failed: () => void): void {
		try {
			if (!this.channel.connected || !this.channel.send) return failed();
			this.channel.send(frame, error => { if (error) failed(); });
		} catch { failed(); }
	}
}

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
