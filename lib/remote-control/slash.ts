// Remote slash prompts and `get_commands` (DESIGN.md §§6.3, 8.5, 23.1). No pi imports.
import { TREE_COMMAND } from "./rewind.ts";

/**
 * Commands a remote prompt may never run. `rc` is here for security: pairing, unpairing and the auto-attach
 * setting must not be reachable from the hub, or control of one session would become control of the device.
 * The rest cannot be dispatched as session prompts. Some have a separate panel action (REMOTE_BUILTINS).
 */
export const TERMINAL_ONLY: { name: string; description: string }[] = [
	{ name: "rc", description: "Pi Remote: attach, pair and settings" },
	{ name: "model", description: "Select a model" },
	{ name: "thinking", description: "Set thinking level" },
	{ name: "settings", description: "Settings" },
	{ name: "resume", description: "Resume another session" },
	{ name: "new", description: "Start a new session" },
	{ name: "tree", description: "Navigate the session tree" },
	{ name: "fork", description: "Fork the session" },
	{ name: "clone", description: "Clone the session" },
	{ name: "login", description: "Log in to a provider" },
	{ name: "logout", description: "Log out of a provider" },
	{ name: "reload", description: "Reload extensions, skills and prompts" },
	{ name: "quit", description: "Quit pi" },
	{ name: "exit", description: "Quit pi" },
	{ name: "share", description: "Share the session" },
	{ name: "export", description: "Export the session" },
	{ name: "copy", description: "Copy the last reply" },
	{ name: "hotkeys", description: "Show keyboard shortcuts" },
	{ name: "changelog", description: "Show the changelog" },
	{ name: "session", description: "Session info" },
	{ name: "scoped-models", description: "Choose the models to cycle through" },
	{ name: "mcp", description: "MCP servers" },
	{ name: "trust", description: "Save a project trust decision" },
	{ name: "import", description: "Import a session file" },
	{ name: "bug", description: "Report a bug to the Pi developers" },
	{ name: "llama", description: "llama.cpp settings" },
	{ name: "debug", description: "Show debug information" },
	{ name: "arminsayshi", description: "Pi terminal command" },
	{ name: "dementedelves", description: "Pi terminal command" },
];

const TERMINAL_ONLY_NAMES = new Set(TERMINAL_ONLY.map((c) => c.name));

/**
 * Commands this package registers only for its own use (§16.2: the agent invokes `rc-tree` itself). They are
 * never listed in `get_commands` and a remote prompt may never run them.
 */
export const HIDDEN_COMMANDS = new Set([TREE_COMMAND]);

/** The hidden command a remote text would reach, matched as loosely as `terminalOnlyName`. */
export function hiddenCommandName(text: string): string | undefined {
	const m = /^\s*\/(\S+)/.exec(String(text ?? ""));
	if (!m) return undefined;
	const name = m[1].toLowerCase().replace(/:\d+$/, "");
	return HIDDEN_COMMANDS.has(name) ? name : undefined;
}

/** Built-ins the panel handles without forwarding the slash text (except /compact and /name with arguments). */
const PANEL_ACTIONS = new Set(["model", "thinking", "tree", "fork", "clone", "new", "resume", "quit", "session", "copy"]);
export const REMOTE_BUILTINS = [
	{ name: "compact", description: "Compact the conversation context (optional instructions)" },
	{ name: "name", description: "Rename this session" },
	...TERMINAL_ONLY.filter(c => PANEL_ACTIONS.has(c.name)),
].map(c => ({ ...c, source: "builtin" }));

/**
 * Whether a known command of each `pi.getCommands()` source still does its job when sent while pi is busy.
 * pi's docs (extensions.md, sendUserMessage) say text queued with `deliverAs` reaches the model as plain text,
 * but pi 1.7.0 dispatches extension commands at once and expands skills and prompt templates before queueing.
 * The "slash prompts while busy" step of test/remote-control/e2e.mjs pins this; set a source to false to make
 * it wait for idle ("/<cmd> can run once pi is idle").
 */
export const RUNS_WHILE_BUSY: Record<string, boolean> = { extension: true, prompt: true, skill: true };

/**
 * The terminal-only command a remote text would reach, or undefined. Deliberately looser than pi's own parsing:
 * leading whitespace, any case, any whitespace after the name and a `:<n>` duplicate suffix all count.
 */
export function terminalOnlyName(text: string): string | undefined {
	const m = /^\s*\/(\S+)/.exec(String(text ?? ""));
	if (!m) return undefined;
	const name = m[1].toLowerCase().replace(/:\d+$/, "");
	return TERMINAL_ONLY_NAMES.has(name) ? name : undefined;
}

/** The command name pi itself would look up for this text (everything after "/" up to the first space). */
export function piCommandName(text: string): string | undefined {
	if (!text.startsWith("/")) return undefined;
	const space = text.indexOf(" ");
	return space === -1 ? text.slice(1) : text.slice(1, space);
}

export type SlashAction =
	| { kind: "compact"; instructions?: string }
	| { kind: "rename"; name: string }
	| { kind: "reject"; error: string }
	| { kind: "send" };

export function classifySlashPrompt(text: string): SlashAction {
	const terminal = terminalOnlyName(text);
	if (terminal) return { kind: "reject", error: `/${terminal} only works in the terminal` };
	const hidden = hiddenCommandName(text);
	if (hidden) return { kind: "reject", error: `/${hidden} cannot be sent from the panel` };
	const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(String(text ?? "").trim());
	if (!m) return { kind: "send" };
	const name = m[1];
	const rest = (m[2] ?? "").trim();
	if (name === "compact") return rest ? { kind: "compact", instructions: rest } : { kind: "compact" };
	if (name === "name") return rest ? { kind: "rename", name: rest } : { kind: "reject", error: "Usage: /name <name>" };
	return { kind: "send" };
}

export type CommandInfo = { name: string; description?: string; source: string };

/**
 * `get_commands`: pi's commands with their own source, then `builtin` for the panel's built-ins and
 * `terminal` for commands with no panel action, whether or not pi lists them. Each name appears once.
 */
export function remoteCommandList(piCommands: CommandInfo[]): { name: string; description: string; source: string }[] {
	const out: { name: string; description: string; source: string }[] = [];
	const names = new Set<string>();
	const piDescriptions = new Map<string, string>();
	const builtins = new Set(REMOTE_BUILTINS.map((c) => c.name));
	for (const c of piCommands ?? []) {
		if (typeof c?.name !== "string" || !c.name || names.has(c.name) || builtins.has(c.name) || hiddenCommandName(`/${c.name}`)) continue;
		const terminal = terminalOnlyName(`/${c.name}`);
		if (terminal === c.name) {
			// Listed below with the other terminal-only commands.
			if (c.description) piDescriptions.set(terminal, c.description);
			continue;
		}
		names.add(c.name);
		out.push({ name: c.name, description: c.description ?? "", source: terminal ? "terminal" : String(c.source) });
	}
	for (const c of REMOTE_BUILTINS) out.push({ ...c });
	for (const c of TERMINAL_ONLY) {
		if (builtins.has(c.name)) continue;
		out.push({ name: c.name, description: piDescriptions.get(c.name) ?? c.description, source: "terminal" });
	}
	return out;
}
