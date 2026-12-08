// Foreground `bash` that can be moved to the background (docs/shells.md §10). Pi's own local shell
// operations run the command; this file only wraps them, so a call that is never handed over is stock pi.
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createBashToolDefinition,
	createLocalBashOperations,
	type BashOperations,
	type ExtensionAPI,
	type UserBashEvent,
} from "@earendil-works/pi-coding-agent";
import type { AttachedCommand, AttachOptions, HandOverReason, ShellSession } from "./runner.ts";
import { clock, type Clock } from "./wakes.ts";

type Exec = BashOperations["exec"];
type ExecOptions = Parameters<Exec>[2];
type ToolResult = {
	content: { type: string; text?: string }[];
	details?: object;
	structuredContent?: object;
	isError?: boolean;
};
export interface HandOver {
	id: string;
	reason: HandOverReason;
	afterMs: number;
}

export const BACKGROUND_SENTENCE =
	"A running command can be moved to the background by the user or when its timeout is reached; the result then says so and names its shell_job id.";
export const STOPPED_STATUS = "Command stopped by the user";
/** `exit_code` of a handed-over call's structuredContent: never a real exit status (0 to 255). */
export const BACKGROUND_EXIT_CODE = -1;

// Same validation and messages as pi's local backend, which this wrapper calls without a timeout.
const MAX_TIMEOUT_MS = 2_147_483_647;
function timeoutMs(timeout: number | undefined) {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid timeout: must be a finite number of seconds");
	if (timeout * 1000 > MAX_TIMEOUT_MS) throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
	return timeout * 1000;
}

export function handOverStatus({ id, reason, afterMs }: HandOver, timeout: number | undefined) {
	const moved =
		reason === "timeout"
			? `Command did not complete within its ${timeout}s timeout and was moved to the background as shell job ${id}.`
			: `Command was moved to the background by the user after ${Math.round(afterMs / 1000)}s and is still running as shell job ${id}.`;
	return `${moved} You will get a shell-event message when it ends; don't sleep or poll. shell_job read id ${id} shows its output.`;
}
export const userBashNote = (id: string) => `[moved to the background as shell job ${id}]`;

/**
 * The `shellPath` setting as pi uses it. Pi's SettingsManager.getShellPath() normalises it, but an extension
 * only gets the raw settings (`getSettings()`), so this mirrors pi 1.7.0's normalizePath with its defaults:
 * Windows drive paths on win32, `~` and `~/`, `file://` URLs.
 */
export function shellPathSetting(pi: Pick<ExtensionAPI, "getSettings">): string | undefined {
	let path = pi.getSettings().shellPath;
	if (!path) return path;
	if (process.platform === "win32" && path.startsWith("/") && !path.startsWith("//") && !path.includes("\\")) {
		const match = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
		if (match) path = `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
	}
	if (path === "~") return homedir();
	if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) return join(homedir(), path.slice(2));
	return /^file:\/\//.test(path) ? fileURLToPath(path) : path;
}

/**
 * One foreground command. `operations.exec` calls pi's exec with its own abort signal and no timeout.
 * While attached, output goes to pi and to the session's ring; a hand-over settles this promise at once
 * while pi's exec goes on feeding the adopted job.
 */
export class ForegroundExec {
	readonly operations: BashOperations;
	handOver?: HandOver;
	stopped = false;
	/** Bytes passed on to pi: none means the built-in shows "(no output)". */
	forwarded = 0;
	private session: ShellSession | undefined;
	private exec: Exec;
	private options: AttachOptions;
	private userBash: boolean;
	private clock: Clock;
	constructor(session: ShellSession | undefined, exec: Exec, options: AttachOptions, userBash = false, c: Clock = clock) {
		this.session = session;
		this.exec = exec;
		this.options = options;
		this.userBash = userBash;
		this.clock = c;
		this.operations = { exec: (command, cwd, o) => this.run(command, cwd, o) };
	}
	private async run(command: string, cwd: string, options: ExecOptions): Promise<{ exitCode: number | null }> {
		const { onData, signal, timeout, env } = options;
		const deadline = timeoutMs(timeout);
		const inner = new AbortController(),
			result = Promise.withResolvers<{ exitCode: number | null }>(),
			startedAt = this.clock.now();
		let timer: unknown,
			timedOut = false,
			lastByte = 10;
		const untie = () => {
			signal?.removeEventListener("abort", onAbort);
			if (timer !== undefined) this.clock.cancel(timer);
			timer = undefined;
		};
		// The wrapper's own abort (Esc, a refused deadline): at once, before pi's exec settles, nothing can
		// hand the command over any more and its deadline is gone.
		const abortAttached = () => {
			if (inner.signal.aborted) return;
			attached?.aborting(); // only called once `attached` is set
			untie();
			inner.abort();
		};
		const onAbort = () => abortAttached();
		const attached: AttachedCommand | undefined = this.session?.attach(this.options, {
			release: (id, reason) => {
				untie(); // Esc no longer reaches it
				this.handOver = { id, reason, afterMs: this.clock.now() - startedAt };
				if (this.userBash) onData(Buffer.from(`${lastByte === 10 ? "" : "\n"}${userBashNote(id)}\n`));
				result.resolve({ exitCode: this.userBash ? null : 0 });
			},
			abort: (why) => {
				if (inner.signal.aborted) return; // a later Stop does not replace the first cause
				if (why === "stop") this.stopped = true;
				untie();
				inner.abort();
			},
		});
		if (!attached) return this.exec(command, cwd, options);
		if (signal?.aborted) abortAttached();
		else {
			signal?.addEventListener("abort", onAbort, { once: true });
			if (deadline !== undefined)
				timer = this.clock.later(() => {
					timer = undefined;
					if ("refused" in attached.background("timeout")) {
						timedOut = true;
						abortAttached();
					}
				}, deadline);
		}
		const forward = (chunk: Buffer) => {
			if (!attached.data(chunk)) return;
			this.forwarded += chunk.length;
			if (chunk.length) lastByte = chunk[chunk.length - 1];
			onData(chunk);
		};
		this.exec(command, cwd, { onData: forward, signal: inner.signal, env }).then(
			(r) => {
				untie();
				attached.end({ exitCode: r.exitCode });
				result.resolve(r);
			},
			(e: unknown) => {
				untie();
				const aborted = inner.signal.aborted && e instanceof Error && e.message === "aborted";
				attached.end(aborted ? { aborted: true } : { error: e instanceof Error ? e.message : String(e) });
				// Refused hand-over at the deadline: the error pi's backend gives a timeout.
				if (aborted && timedOut) result.reject(new Error(`timeout:${timeout}`));
				else if (aborted && this.stopped && !this.userBash) result.resolve({ exitCode: 0 }); // rewritten by the tool
				else result.reject(e);
			},
		);
		return result.promise;
	}
	/** A model call's result: stock unless it was handed over or stopped from Pi Remote. */
	finish(result: ToolResult, timeout: number | undefined): ToolResult {
		const output = this.forwarded ? result.content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("") : "";
		const withStatus = (status: string) => (output ? `${output}\n\n${status}` : status);
		if (this.stopped) throw new Error(withStatus(STOPPED_STATUS));
		if (!this.handOver) return result;
		const background = { id: this.handOver.id, reason: this.handOver.reason };
		return {
			content: [{ type: "text", text: withStatus(handOverStatus(this.handOver, timeout)) }],
			details: { ...result.details, background },
			structuredContent: { ...result.structuredContent, exit_code: BACKGROUND_EXIT_CODE, background },
		};
	}
}

/**
 * The `bash` override: pi's built-in definition (schema, prompt text, renderers, result shape) plus one
 * sentence, executed per call with the wrapped operations and pi's commandPrefix/shellPath settings.
 * `topLevel(toolCallId)`: whether the call has a transcript block (no parentToolCallId); only such a call
 * is offered to Pi Remote. A nested call (codemode's `tools.bash`) can still be handed over.
 */
export function backgroundableBash(
	pi: Pick<ExtensionAPI, "getSettings">,
	session: () => ShellSession | undefined,
	topLevel: (toolCallId: string) => boolean,
) {
	const builtIn = createBashToolDefinition(process.cwd());
	return {
		...builtIn,
		description: `${builtIn.description} ${BACKGROUND_SENTENCE}`,
		async execute(...[toolCallId, params, signal, onUpdate, ctx]: Parameters<typeof builtIn.execute>) {
			const commandPrefix = pi.getSettings().shellCommandPrefix,
				shellPath = shellPathSetting(pi);
			const foreground = new ForegroundExec(session(), createLocalBashOperations({ shellPath }).exec, {
				command: params.command,
				...(topLevel(toolCallId) ? { call: toolCallId } : {}),
				wake: "exit",
			});
			const call = createBashToolDefinition(ctx.cwd, { operations: foreground.operations, commandPrefix, shellPath });
			const result = await call.execute(toolCallId, params, signal, onUpdate, ctx);
			return foreground.finish(result, params.timeout) as typeof result;
		},
	};
}

/** `user_bash`: the owner's `!command` (wakes without a turn) or `!!command` (ends silently). */
export function userBashOperations(pi: Pick<ExtensionAPI, "getSettings">, session: ShellSession, event: Pick<UserBashEvent, "command" | "excludeFromContext">) {
	const local = createLocalBashOperations({ shellPath: shellPathSetting(pi) });
	return new ForegroundExec(session, local.exec, { command: event.command, wake: event.excludeFromContext ? "none" : "exit", quiet: true }, true)
		.operations;
}
