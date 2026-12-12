/**
 * Pi Remote agent: attaches this pi session to a self-hosted hub (Home Assistant add-on on the LAN) so it
 * can be watched and driven from a browser. Contract: pi_remote/DESIGN.md §6 and §8 in the homelab repo.
 *
 *   /rc                 attach or show status; pair first with /rc pair <url> <code>
 *   /rc on | off        attach / detach this session (remembered in the session)
 *   /rc status          connection, hub, device, session, viewers, last error
 *   /rc pair [url] CODE pair this device (code from Home Assistant → Pi → Devices → Add device)
 *   /rc unpair          forget the credentials
 *   /rc auto [on|off]   attach every new interactive session
 *   /rc settings        settings panel
 *   --rc / PI_RC=1      attach at start; PI_RC=0 never attaches at start
 *   PI_SUBAGENT_CHILD=1 (set by pi-subagents for its children) never attaches at start
 *
 * Subagents (DESIGN.md §11): with a hub that lists the `subagents` feature, the runs this session delegated with
 * pi-subagents are reported as `subs` ops and can be steered, paused, resumed, stopped and read from the browser.
 *
 * Going back and branching (DESIGN.md §§16, 23.1): pi's tree and fork functions exist only in a command handler,
 * so the agent invokes its own hidden `/rc-tree` command with a per-instance random token; it is never listed
 * for or accepted from the hub.
 *
 * Credentials: <agentDir>/remote-control.json (0600). Nothing connects from the factory; sockets and
 * timers live between session_start (or a command) and session_shutdown.
 */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, getSettingsListTheme, VERSION } from "@earendil-works/pi-coding-agent";
import * as piSdk from "@earendil-works/pi-coding-agent";
import * as piAi from "@earendil-works/pi-ai";
import { Container, getKeybindings, type SettingItem, SettingsList } from "@earendil-works/pi-tui";
import { randomBytes } from "node:crypto";
import { accessSync, existsSync, constants as fsConstants, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDLE_COMPACTION_COMMITTED, idleCompactionAttempt } from "../lib/idle-compact/quiet.ts";
import { IDLE_COMPACTION_STATE, type IdleCompactionState } from "../lib/idle-compact/state.ts";
import { Activity } from "../lib/remote-control/activity.ts";
import { parseRcArgs, type RcArgs, rcCompletions } from "../lib/remote-control/args.ts";
import { clearHostedQueue } from "../lib/remote-control/clear-hosted-queue.ts";
import {
	CONFIG_FILE,
	isPaired,
	loadConfig,
	normalizeHubUrl,
	type HubUrl,
	type PairedConfig,
	type RcConfig,
	samePairing,
	saveConfig,
	withoutCredentials,
} from "../lib/remote-control/config.ts";
import { staleDaemonWarning } from "../lib/remote-daemon/status.mjs";
import { sessionFileExists } from "../lib/remote-daemon/storage.mjs";
import { type ByeReason, HubConnection } from "../lib/remote-control/connection.ts";
import { buildContextBreakdown } from "../lib/remote-control/context.ts";
import { DialogTracker } from "../lib/remote-control/dialogs.ts";
import { registerFileTool } from "../lib/remote-control/file-tool.ts";
import { HostedDialogs } from "../lib/remote-control/hosted-dialog.ts";
import { HOSTED_ACTIVITY, HostedHolds, SUBAGENT_HOLDS_UNAVAILABLE, type Holds } from "../lib/remote-control/hosted-holds.ts";
import { requestPairing, requestUnpair } from "../lib/remote-control/hub-http.ts";
import { HubPinMismatchError } from "../lib/remote-control/hub-tls.ts";
import { HubTunnelError } from "../lib/remote-control/hub-tunnel.ts";
import { contentText, firstUserText } from "../lib/remote-control/items.ts";
import { MODEL_DEFAULTS_CAP, modelDefaultsCommand, THINKING_LEVELS } from "../lib/remote-control/model-defaults.ts";
import { modelRefusal, selectableModels } from "../lib/remote-control/models.ts";
import { LiveSession } from "../lib/remote-control/live-session.ts";
import { ATTACHMENT_CAP, AttachmentInbox, AttachmentPins, AttachmentReceipts, projectAttachments, supportsAttachments } from "../lib/remote-control/attachments.ts";
import { PendingMessages } from "../lib/remote-control/pending-messages.ts";
import { createSeenGate, isTerminalPresenceInput, supportsTerminalPresence } from "../lib/remote-control/presence.ts";
import { COMPACTION_IN_PROGRESS, decideRemotePrompt, HostedPromptClient, type PromptContent, waitForQuietCompaction } from "../lib/remote-control/remote-prompt.ts";
import {
	altCounts,
	checkRewind,
	type CommandListing,
	forkAdmissionRefusal,
	isTreeCommandText,
	listVersions,
	type MessageReply,
	messageReply,
	navigateMove,
	type Origin,
	ORIGIN_ENTRY,
	type OriginRecord,
	parseTreeArgs,
	REWIND_COMMANDS,
	REWIND_ERRORS,
	rewindMove,
	type RewindOp,
	sessionOrigin,
	TREE_COMMAND,
	treeCommandText,
	treeInvocationName,
	type TreeOp,
	validOrigin,
} from "../lib/remote-control/rewind.ts";
import { Shells, shellHoldCount, shellSessionView, shellsRunning } from "../lib/remote-control/shells.ts";
import { piCommandName, remoteCommandList } from "../lib/remote-control/slash.ts";
import {
	IMAGES_NOT_RESENT,
	IMAGES_NOT_RESENT_ENTRY,
	restoreTerminalQueue,
	stopReplayContent,
	takeHostedQueue,
	takeTerminalQueue,
	WAITING_NOT_SENT,
	WAITING_NOT_SENT_ENTRY,
	type StopQueue,
} from "../lib/remote-control/stop-pending.ts";
import {
	cleanHubText,
	type ConnState,
	decideAttach,
	footerText,
	formatStatus,
	latestRcChoice,
	oneLineStatus,
	sessionTitle,
	type StatusInfo,
} from "../lib/remote-control/status.ts";
import {
	controlDirectoryReady,
	resumeFileMatches,
	insideFolder,
	processGone,
	readBounded,
	readJsonFile,
	subagentAuthority,
	STATUS_MAX_BYTES,
	sessionFolderOf,
	statusFileOf,
	subagentRunsRoot,
} from "../lib/remote-control/subagent-files.ts";
import { watchSubagentHolds } from "../lib/remote-control/subagent-holds.ts";
import { agentsStatusLine, isActiveState } from "../lib/remote-control/subagent-runs.ts";
import { NOT_AVAILABLE, Subagents } from "../lib/remote-control/subagents.ts";
import { daemonRequest, moveError } from "../lib/remote-control/takeover-local.mjs";
import { END_RECEIPT, MOVE_RECEIPT, RELEASE_GATE, SessionEnd, SessionMove, takeSession } from "../lib/remote-control/takeover.ts";
import { wrapTerminalDialogs } from "../lib/remote-control/terminal-dialogs.ts";
import { cleanNotice, wrapNotices } from "../lib/remote-control/notices.ts";
import { Transcript } from "../lib/remote-control/transcript.ts";
import { WaitingTracker } from "../lib/remote-control/waiting.ts";

const OWN_FILE = fileURLToPath(import.meta.url);
/** Two spellings of one file (pi keeps the path an extension was loaded by). */
const samePath = (a: string, b: string, platform: NodeJS.Platform): boolean => {
	try {
		if (platform === "win32") return realpathSync.native(a).toLowerCase() === realpathSync.native(b).toLowerCase();
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
};
const { resolveModelScopeWithDiagnostics, SettingsManager } = piSdk;
const { clampThinkingLevel, getSupportedThinkingLevels } = piAi;
const supportsModelDefaults = typeof resolveModelScopeWithDiagnostics === "function" && typeof getSupportedThinkingLevels === "function" &&
	typeof clampThinkingLevel === "function" && typeof SettingsManager?.create === "function" &&
	typeof SettingsManager?.prototype.getProjectSettings === "function" && typeof SettingsManager.prototype.getGlobalSettings === "function" &&
	typeof SettingsManager.prototype.setModelThinkingLevel === "function" && typeof SettingsManager.prototype.removeModelThinkingLevel === "function";
const DEFAULT_RESERVE_TOKENS = 16384;
const BASH_POLL_MS = 300;
const BASH_POLL_MAX_MS = 15 * 60_000;
/** `/rc on` and bare `/rc` attach only in these modes (§8.3); `pi -p` and JSON runs never do. */
const ATTACH_MODES = ["tui", "rpc"];
const DETACH_RECEIPT = "Detached from Pi Remote. /rc on to attach again.";
/** A panel detach lasts across extension reloads and session switches, but not across pi runs. */
const REMOTE_DETACH_KEY = Symbol.for("pi-setup.remote-control.remote-detach.v1");
const runState = globalThis as typeof globalThis & { [REMOTE_DETACH_KEY]?: true };

type Any = any;

const errText = (err: unknown): string => {
	const e = err as { message?: string; cause?: { code?: string; message?: string } };
	const msg = e?.message ?? String(err);
	const cause = e?.cause?.code ?? e?.cause?.message;
	return cause && !msg.includes(cause) ? `${msg} (${cause})` : msg;
};

const userName = (platform: NodeJS.Platform) => {
	try {
		return userInfo().username;
	} catch {
		return (platform === "win32" ? process.env.USERNAME ?? process.env.USER : process.env.USER) ?? "";
	}
};

const round1 = (v: number | null | undefined) => (typeof v === "number" ? Math.round(v * 10) / 10 : null);

/** Node timers, unref'd so subagent reporting never keeps pi alive. */
const unrefTimers = {
	now: () => Date.now(),
	setTimeout: (fn: () => void, ms: number) => {
		const t = setTimeout(fn, ms);
		t.unref?.();
		return t;
	},
	clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const SUB_COMMANDS = new Set(["sub_steer", "sub_pause", "sub_stop", "sub_resume", "sub_get", "sub_answer"]);
const PASSIVE_COMMANDS = new Set(["get_model_defaults", "get_context", "get_models", "get_commands", "shell_get", "sub_get", "versions"]);

/** How long a panel tree operation may take from the request to the end of pi's own call. */
const TREE_TIMEOUT_MS = 25_000;
const TREE_TIMEOUT = "pi did not answer in time. Try again.";
const TREE_CANCELLED = "Another extension cancelled this.";
/** `runCmd` result of a command whose reply is sent elsewhere (a fork is answered by the new session's instance). */
const REPLIED = Symbol("replied");
/** How long a forked request waits for the new session's instance to take it (§16.2). */
const PARKED_FORK_MS = 10_000;

/** A panel tree operation, from the socket command to the end of pi's call. */
type TreeRequest = {
	seq: number;
	op: TreeOp;
	/** The named entry (for `navigate` the version; for `clone` the current leaf). */
	entryId: string;
	conn: HubConnection;
	gen: number;
	reqId: unknown;
	admittedAt: number;
	/** `queued` until the hidden command's handler takes it; `settled` once it can no longer change anything. */
	state: "queued" | "running" | "settled";
	/** Its socket reply has gone out or will not be sent by this request (answered, timed out, cancelled). */
	replied: boolean;
	resolve: (data: object | typeof REPLIED) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
	/** fork: bound to its own `session_before_fork` (`calling` once pi's fork was called, `claimed` once seen). */
	fork?: { calling: boolean; claimed: boolean; refused: boolean; reply?: MessageReply };
};

/**
 * A panel fork whose old instance has shut down: the new instance (`session_start` reason `fork`, same process)
 * answers on the old connection with its own session id, attaches, and closes that connection (§16.2).
 */
type ParkedFork = {
	conn: HubConnection | undefined;
	gen: number;
	/** Undefined when the request was already answered (timed out) or came on an earlier socket. */
	reqId: unknown;
	/** Branch reply. Clone has no reply data. */
	reply?: MessageReply;
	/** The old session was attached: the new one records the `/rc on` choice (a terminal `/fork` does not). */
	attach: boolean;
	timer: ReturnType<typeof setTimeout>;
};
const PARKED_FORKS_KEY = Symbol.for("pi-setup.remote-control.parked-forks.v1");
const parkedForks = (): Map<string | null, ParkedFork> => {
	const g = globalThis as typeof globalThis & { [PARKED_FORKS_KEY]?: Map<string | null, ParkedFork> };
	return (g[PARKED_FORKS_KEY] ??= new Map());
};

/**
 * Fork origins handed from the old extension instance (`session_before_fork`) to the new one (`session_start`
 * reason `fork`), by the old session file. Extensions are loaded afresh for the new session, so this lives on
 * globalThis.
 */
const FORK_ORIGINS_KEY = Symbol.for("pi-setup.remote-control.fork-origins.v1");
const forkOrigins = (): Map<string, Origin> => {
	const g = globalThis as typeof globalThis & { [FORK_ORIGINS_KEY]?: Map<string, Origin> };
	return (g[FORK_ORIGINS_KEY] ??= new Map());
};

export default function (pi: ExtensionAPI, platform = process.platform) {
	const fileStore = platform !== "win32";
	const runsRoot = platform !== "win32" ? subagentRunsRoot() : undefined;
	pi.registerFlag("rc", { description: "Attach this session to the Pi Remote hub", type: "boolean", default: false });

	// Latest context of this instance; undefined after session_shutdown (it goes stale then).
	let ctx: ExtensionContext | undefined;
	let disposed = false;
	let live: LiveSession | undefined;
	let terminalExitReceipt: string | undefined;
	let releaseGate: { reqId: number; idle: boolean; committed?: boolean } | undefined;
	let taking = false;
	let unsubscribeHandoffInput: (() => void) | undefined;
	const hosted = process.env.PI_RC_HOSTED === "1";
	const subagentChild = process.env.PI_SUBAGENT_CHILD === "1";
	const hostedHolds = hosted && process.connected ? new HostedHolds() : undefined;
	let hostedPrompt: HostedPromptClient | undefined;
	let holdPoll: ReturnType<typeof setInterval> | undefined;
	let idleCompact: IdleCompactionState = null;
	let hostedCommands = 0;
	let offShellView: (() => void) | undefined;
	const sendHosted = (message: object): boolean => {
		if (!process.connected || !process.send) return false;
		try { process.send(message, () => {}); return true; } catch { return false; }
	};
	const subagentHolds = hostedHolds && watchSubagentHolds({
		events: pi.events,
		session: () => ctx && { id: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile() ?? null },
		installed: () => pi.getAllTools().some(t => t.name === "subagent"),
		changed: () => reportHolds(),
		unavailable: () => sendHosted({ t: SUBAGENT_HOLDS_UNAVAILABLE }),
	});
	const supportsTerminalControls = (c: ExtensionContext) => c.mode === "tui" && !hosted;
	const supportsMove = (c: ExtensionContext) => platform === "linux" && supportsTerminalControls(c) && !subagentChild;

	let conn: HubConnection | undefined;
	let attachedConfig: PairedConfig | undefined;
	let pairingPoll: ReturnType<typeof setInterval> | undefined;
	let pairingGeneration = 0;
	let state: ConnState = "detached";
	let viewers = 0;
	let hubName: string | undefined;
	let connectedAt: number | undefined;
	let lastError: string | undefined;
	let notifiedFatal = false;

	// Agent activity mirrored into `state` ops.
	const activity = new Activity();
	let inbox: AttachmentInbox | undefined;
	const attachmentPins = new AttachmentPins();
	let attachmentReceipts: AttachmentReceipts | undefined;
	const pending = new PendingMessages(text => inbox ? projectAttachments(text) : undefined);
	const prompts = new WaitingTracker();
	const dialogs = new DialogTracker(() => {
		if (ready()) sendState({ dialog: dialogs.state });
		else reportHolds();
	});
	let unwrapTerminalDialogs: (() => void) | undefined;
	let unwrapNotices: (() => void) | undefined;
	let hostedDialogs: HostedDialogs | undefined;
	const onHostedDialog = (message: unknown) => hostedDialogs?.receive(message);
	const closeHostedDialogs = () => {
		hostedDialogs?.cancelAll();
		hostedDialogs = undefined;
	};
	let firstRunMessage = false;
	let terminalQueue: StopQueue | undefined;
	let clearingHostedQueue = false;
	let stopReplay: { texts: string[]; answered: boolean; receipt?: string } | undefined;
	let requestedReplay: string | undefined;
	let reportsReplay = false;
	let modelDefaultsEnabled = false;
	const preparingReplay = () => !!terminalQueue || clearingHostedQueue;
	let lastTitle: string | undefined;

	const ready = () => !!conn?.ready;
	// Transcript work (items, tool output) is done only while connected; a snapshot on every ready catches up.
	const transcript = new Transcript({
		send: (op) => conn?.send(op) ?? false,
		attached: ready,
		streaming: () => viewers > 0 && ready(),
		includeSubagentRuns: !!runsRoot,
		builtinFileTools: () => new Set(pi.getAllTools().filter(t => t.sourceInfo?.source === "builtin" && t.sourceInfo.path === `builtin:${t.name}`).map(t => t.name)),
		userEntry: (message) => {
			const c = ctx;
			if (!c || disposed) return undefined;
			const branch = c.sessionManager.getBranch();
			const entry = branch.findLast((e: Any) => e.type === "message" && e.message === message);
			if (!entry) return undefined;
			const alt = altCounts(c.sessionManager.getEntries()).get(entry.id);
			return alt ? { id: entry.id, alt } : { id: entry.id };
		},
		branch: () => (ctx && !disposed ? ctx.sessionManager.getBranch() : []),
		branchCursor: () => {
			const sm = !disposed ? ctx?.sessionManager : undefined;
			return sm && { leaf: sm.getLeafEntry(), entry: id => sm.getEntry(id) };
		},
		resync: () => sendSnapshot(),
	});
	// Every op goes through the transcript, so none overtakes a user `add` that waits for its entry id (§16.1).
	const send = (op: object): boolean => transcript.send(op);

	// Subagents (§11): active only while connected to a hub that lists the feature; started again on every ready.
	let bootId: Promise<string | undefined> | undefined;
	const sessionFolder = () => sessionFolderOf(ctx?.sessionManager.getSessionFile());
	const subagents = runsRoot ? new Subagents({
		events: pi.events,
		timers: unrefTimers,
		session: () => ({
			file: ctx?.sessionManager.getSessionFile() ?? null,
			id: ctx?.sessionManager.getSessionId() ?? "",
			cwd: ctx?.cwd ?? "",
		}),
		branch: () => (ctx && !disposed ? ctx.sessionManager.getBranch() : []),
		readJournal: readBounded,
		readStatus: async (id, budget, signal) => {
			const file = statusFileOf(runsRoot, id);
			return file ? readJsonFile(file, STATUS_MAX_BYTES, budget, signal) : undefined;
		},
		authority: subagentAuthority(getAgentDir()),
		processGone: async (st) => {
			bootId ??= readFile("/proc/sys/kernel/random/boot_id", "utf8").then((s) => s.trim(), () => undefined);
			return processGone(st, await bootId);
		},
		ownPid: process.pid,
		controlReady: (id, signal) => controlDirectoryReady(runsRoot, id, signal),
		childReadable: async (file, signal) => insideFolder(file, sessionFolder()) && !!await readBounded(file, 0, 0, signal),
		resumeMatches: (id, file, budget, signal) => resumeFileMatches(runsRoot, id, file, budget, signal),
		childReader: (file) => insideFolder(file, sessionFolder()) ? (from, max, signal) => readBounded(file, max, from, signal) : undefined,
		send: (subs) => send({ t: "subs", subs }),
		viewers: () => viewers,
		sendUserMessage: async (text) => {
			const c = ctx;
			if (!c || disposed) throw new Error("session is closing");
			checkHandoffAdmission();
			pi.events.emit("remote-control:owner-prompt", { sessionId: c.sessionManager.getSessionId() });
			// The generated supervisor-answer prompt never starts with a slash.
			await sendPanelPrompt(text, c.isIdle() ? undefined : { deliverAs: "steer" });
		},
	}) : undefined;
	const shells = new Shells({
		events: pi.events,
		timers: unrefTimers,
		viewers: () => viewers,
		send: (value) => send({ t: "shells", shells: value }),
	});
	let unsubscribePresence: (() => void) | undefined;
	const stopPresence = () => {
		unsubscribePresence?.();
		unsubscribePresence = undefined;
	};

	// pi gives extensions no message_end for `!command` runs or for custom messages appended while idle, so new
	// branch entries are scanned for them (after user_bash, on a poll until the run is recorded, and at turn ends).
	let bashPending = 0;
	let bashDeadline = 0;
	let bashPoll: ReturnType<typeof setInterval> | undefined;
	const blockingTools = new Set<string>();
	const terminalBusy = (c: ExtensionContext) => !!activity.waiting || prompts.ownPanelOpen || !!c.ui.getEditorText();
	const handoffBusy = (c: ExtensionContext) => disposed || !!treeOp || c.hasPendingMessages() || terminalBusy(c);
	const handoffBlocked = (c: ExtensionContext) => bashPending > 0 || blockingTools.size !== 0 || shellsRunning(c.sessionManager) ||
		!!subagents?.value?.runs.some(r => isActiveState(r.state));
	async function subagentsRunning(): Promise<boolean> {
		if (!subagents || !pi.getAllTools().some(t => t.name === "subagent")) return false;
		try {
			const status = await subagents.rpc("status");
			return !Number.isSafeInteger(status?.fleet?.totalActive) || status.fleet.totalActive > 0 ||
				!!status.asyncSnapshot?.runs?.some((run: Any) => isActiveState(run.state));
		} catch { return true; }
	}
	const move = new SessionMove({
		request: request => daemonRequest(request, process.env, 5000),
		busy: () => !ctx || taking || handoffBusy(ctx),
		blocked: () => !!ctx && handoffBlocked(ctx),
		checkBlocked: subagentsRunning,
		idle: () => !!ctx && handoffIdle(ctx),
		state: (event) => {
			conn?.send(event);
			ui(c => c.ui.setStatus("rc-move", event.state === "waiting" ? "Moving to Pi Remote after this turn…" : undefined));
		},
		commit: () => finishTerminal(MOVE_RECEIPT),
	});
	const end = new SessionEnd({
		busy: () => !ctx || terminalBusy(ctx),
		idle: () => !!ctx && !treeOp && bashPending <= 0 && handoffIdle(ctx) && !ctx.hasPendingMessages() && !terminalBusy(ctx),
		state: (event) => conn?.send(event),
		commit: () => finishTerminal(END_RECEIPT),
	});

	function finishTerminal(receipt: string) {
		const c = ctx!;
		terminalExitReceipt = receipt;
		ui(() => c.ui.notify(receipt, "info"));
		live?.removeMarker();
		c.shutdown();
	}

	function prepareMove(c: ExtensionContext, liveIdentity?: { sessionId: string; file: string }) {
		const sessionId = c.sessionManager.getSessionId(), file = c.sessionManager.getSessionFile();
		if (!supportsMove(c) || !file || !live?.marked || disposed ||
			(liveIdentity && (liveIdentity.sessionId !== sessionId || liveIdentity.file !== file))) throw new Error("not_available");
		if (end.active) throw new Error("busy");
		const pid = process.pid;
		return move.prepare({ sessionId, file, pid }, liveIdentity && (reason => {
			void daemonRequest({ t: "move_failed", sessionId, pid, reason: moveError(reason) }, process.env, 5000).catch(() => {});
		}));
	}

	function handoffIdle(c: ExtensionContext) {
		return c.isIdle() && !activity.compacting && !activity.compactRequest && !preparingReplay();
	}

	function checkHandoffAdmission(passive = false) {
		if (move.active || (end.active && !passive) || releaseGate !== undefined || taking || (preparingReplay() && !passive)) throw new Error("busy");
	}

	function readLocalHolds(c: ExtensionContext): Omit<Holds, "subagents"> {
		return {
			busy: activity.running || !handoffIdle(c) || c.hasPendingMessages() || hostedCommands > 0 || !!treeOp,
			dialog: terminalBusy(c) || dialogs.state !== null,
			shells: shellHoldCount(c.sessionManager),
			idleCompact,
		};
	}

	function reportHolds(warnMissing = false) {
		if (holdPoll && ctx && !disposed && process.connected) {
			hostedHolds?.report({ ...readLocalHolds(ctx), subagents: subagentHolds?.count(warnMissing) ?? 0 }, sendHosted);
		}
	}

	function bindShellHold() {
		offShellView?.();
		offShellView = ctx && shellSessionView(ctx.sessionManager)?.subscribe(() => reportHolds());
		reportHolds();
	}

	if (hostedHolds) {
		pi.events.on("shells:ready", event => {
			if (event && (event as { sessionId?: unknown }).sessionId === ctx?.sessionManager.getSessionId()) bindShellHold();
		});
		pi.events.on(IDLE_COMPACTION_STATE, event => {
			const r = event as { sessionId?: unknown; state?: IdleCompactionState } | undefined;
			if (r && r.sessionId === ctx?.sessionManager.getSessionId() && (r.state === "armed" || r.state === "running" || r.state === null)) {
				idleCompact = r.state;
				reportHolds();
			}
		});
	}

	function idleGateBusy(c: ExtensionContext): boolean {
		const h = readLocalHolds(c);
		// The provider's snapshot is the last check: a scheduled launch can become visible during the handshake.
		return h.busy || h.dialog || h.shells > 0 || h.idleCompact !== null || taking || move.active || end.active ||
			(subagentHolds?.count(true) ?? 0) > 0;
	}

	// Check identity and idle, then close admission in the same turn. An idle close also needs a
	// commit: activity or a policy change may have reached the daemon before our gate receipt.
	function onReleaseRequest(r: Any) {
		if (r?.t !== RELEASE_GATE || !Number.isSafeInteger(r.reqId)) return;
		if (r.cancel === true) {
			if (releaseGate && releaseGate.reqId === r.reqId) releaseGate = undefined;
			return;
		}
		const c = ctx;
		let error: string | undefined;
		if (!c || disposed || r.sessionId !== c.sessionManager.getSessionId() || r.file !== c.sessionManager.getSessionFile()) error = "not_available";
		else if (r.commit === true) {
			if (!releaseGate?.idle || releaseGate.reqId !== r.reqId || releaseGate.committed) error = "not_available";
			else if (idleGateBusy(c)) error = "busy";
			else releaseGate.committed = true;
		} else if (releaseGate !== undefined || hostedPrompt?.admitting || (r.idle === true ? idleGateBusy(c) : handoffBusy(c) || !handoffIdle(c))) error = "busy";
		else releaseGate = { reqId: r.reqId, idle: r.idle === true };
		sendHosted({ t: RELEASE_GATE, reqId: r.reqId, ok: !error, error, ...(r.commit === true ? { commit: true } : {}) });
	}

	const configFile = () => join(getAgentDir(), CONFIG_FILE);
	const readConfig = (): RcConfig => {
		const r = loadConfig(configFile());
		if (r.error) lastError = r.error;
		return r.config;
	};
	const attached = () => !!conn && !conn.stopped;
	let fileToolRegistered = false;
	function enableFileTool(c: ExtensionContext) {
		if (!fileStore || !ATTACH_MODES.includes(c.mode) || process.env.PI_SUBAGENT_CHILD === "1") return;
		if (!fileToolRegistered) {
			registerFileTool(pi, () => isPaired(readConfig()), () => ready() && transcript.announcedFiles !== undefined);
			fileToolRegistered = true;
		} else {
			const active = pi.getActiveTools();
			if (!active.includes("send_file")) pi.setActiveTools([...active, "send_file"]);
		}
	}

	const ui = (fn: (c: ExtensionContext) => void) => {
		const c = ctx;
		if (!c || disposed) return;
		try {
			fn(c);
		} catch {}
	};
	const notify = (msg: string, type: "info" | "warning" | "error" = "info") => ui((c) => c.ui.notify(cleanHubText(msg, 2000), type));
	/** Hub name for messages; it came from the hub, so it is cleaned. */
	const hubLabel = (cfg: RcConfig) => cleanHubText(cfg.hubName, 100) || cfg.hubUrl;

	const updateFooter = () =>
		ui((c) => {
			let text = footerText(state, viewers);
			if (text && c.mode === "tui") {
				const color = state === "connected" ? "success" : state === "connecting" || state === "retrying" ? "warning" : "error";
				text = c.ui.theme.fg(color, text);
			}
			c.ui.setStatus("rc", text);
		});

	// ---------- state ----------
	const modelInfo = (c: ExtensionContext) => {
		const m = c.model as Any;
		return m ? { provider: m.provider, id: m.id, name: m.name ?? m.id, contextWindow: m.contextWindow ?? null, reasoning: !!m.reasoning,
			...(inbox && { imageCount: m.input?.includes("image") ? m.inputLimits?.images?.maxPerMessage : 0,
				imageBase64Bytes: m.inputLimits?.images?.resize?.maxBytes }) } : null;
	};
	const contextInfo = (c: ExtensionContext) => {
		const u = c.getContextUsage();
		return u ? { tokens: u.tokens ?? null, window: u.contextWindow, percent: round1(u.percent) } : null;
	};
	const titleOf = (c: ExtensionContext, pendingUserText?: string) => {
		const text = firstUserText(c.sessionManager.getBranch()) ?? pendingUserText;
		const projected = inbox && text?.includes("Attached file: ") ? projectAttachments(text) : undefined;
		return sessionTitle(c.sessionManager.getSessionName() ?? null, projected ? projected.text || projected.files[0]?.header.name : text);
	};
	const sessionState = (c: ExtensionContext) => {
		lastTitle = titleOf(c);
		return {
			status: activity.status(),
			waiting: activity.waiting,
			name: c.sessionManager.getSessionName() ?? null,
			title: lastTitle,
			model: modelInfo(c),
			thinking: pi.getThinkingLevel(),
			context: contextInfo(c),
			queued: pending.queued,
		};
	};
	const sendState = (fields: object | undefined) => {
		if (fields) send({ t: "state", ...fields });
		reportHolds();
	};

	function waitingNotSent(c: ExtensionContext, texts: string[], reason?: string) {
		if (c.mode === "tui") {
			restoreTerminalQueue(c.ui, texts);
			c.ui.notify(reason ? `${WAITING_NOT_SENT}: ${reason}` : WAITING_NOT_SENT, "warning");
		} else {
			pi.appendEntry(WAITING_NOT_SENT_ENTRY, { text: (reason ? [reason, ...texts] : texts).join("\n\n") });
			scanAppended();
		}
	}

	function snapshotTerminalStop(c: ExtensionContext) {
		const draft = c.ui.getEditorText();
		const entries = pending.entries();
		return () => {
			if (disposed || c.hasPendingMessages()) return; // e.g. Esc was handled by a dialog, not the editor.
			terminalQueue = takeTerminalQueue(c.ui, draft, entries);
			if (!terminalQueue) c.ui.notify(WAITING_NOT_SENT, "warning");
			sendState(pending.clear());
		};
	}

	function replayQueue(c: ExtensionContext, queue: StopQueue | undefined, receipt?: string) {
		if (!queue || disposed) return;
		const { texts, images, imagesOmitted } = queue;
		if (imagesOmitted) {
			const text = `${imagesOmitted} ${imagesOmitted === 1 ? "image" : "images"} from the waiting messages could not be resent`;
			pi.appendEntry(IMAGES_NOT_RESENT_ENTRY, { text });
			scanAppended();
			if (c.mode === "tui") c.ui.notify(`${IMAGES_NOT_RESENT}: ${text}`, "warning");
		}
		if (!texts.length) return;
		const content = stopReplayContent(queue);
		if (!content || !c.model) return waitingNotSent(c, texts);
		const maxImages = c.model.inputLimits?.images?.maxPerMessage;
		if (maxImages !== undefined && images.length > maxImages) {
			return waitingNotSent(c, texts, `The selected model's per-message image limit is ${maxImages}; ${images.length} were waiting.`);
		}
		stopReplay = { texts, answered: false, receipt };
		// Pi's queue already contains expanded text; send it literally.
		try { pi.sendUserMessage(content); }
		catch { stopReplay = undefined; waitingNotSent(c, texts); }
	}

	// Also run on branch changes while detached, so the entry scan never re-sends what a snapshot covers. Behind a
	// held user `add` it is built when it is sent, so it never goes out older than that add.
	const sendSnapshot = () => transcript.whenSent(buildAndSendSnapshot);
	const buildAndSendSnapshot = () => {
		const c = ctx;
		if (!c || disposed) return;
		try {
			const branch = c.sessionManager.getBranch();
			if (!ready()) return transcript.markSeen(branch);
			transcript.sendSnapshot(branch, altCounts(c.sessionManager.getEntries()));
			sendState({ ...sessionState(c), ...pending.state(), dialog: dialogs.state });
		} catch (err) {
			lastError = `snapshot failed: ${errText(err)}`;
		}
	};

	const stopBashPoll = () => {
		clearInterval(bashPoll);
		bashPoll = undefined;
		bashPending = 0;
	};

	const scanAppended = () => {
		const c = ctx;
		if (!c || disposed) return stopBashPoll();
		bashPending -= transcript.scanAppended(c.sessionManager.getBranch());
		if (bashPoll && (bashPending <= 0 || Date.now() > bashDeadline)) stopBashPoll();
	};

	/** `auth.session.parent` (§16.1): where this session was branched from, when known. */
	const originField = (c: ExtensionContext): { parent?: Origin } => {
		try {
			const sm = c.sessionManager;
			const parent = sessionOrigin(sm.getEntries(), sm.getSessionId(), sm.getHeader()?.parentSession);
			return parent ? { parent } : {};
		} catch {
			return {};
		}
	};

	// ---------- connection ----------
	const buildAuth = (cfg: PairedConfig) => {
		const c = ctx;
		if (!c || disposed) throw new Error("session is closing");
		return {
			t: "auth",
			v: 1,
			deviceId: cfg.deviceId,
			token: cfg.token,
			session: {
				id: c.sessionManager.getSessionId(),
				cwd: c.cwd,
				home: homedir(),
				file: c.sessionManager.getSessionFile() ?? null,
				piVersion: VERSION,
				mode: c.mode,
				// §16.1. `auth` goes out before `ready` names the hub's features, so this is always sent; a hub without
				// `rewind` keeps only the session keys it knows.
				caps: ["rewind", ...(supportsMove(c) ? ["move"] : []), ...(supportsTerminalControls(c) ? ["detach", "end"] : []),
					...(unwrapTerminalDialogs || hostedDialogs ? ["dialogs"] : []),
					...(supportsAttachments(getAgentDir(), platform) ? [ATTACHMENT_CAP, "attachment_receipts"] : []),
					...(supportsModelDefaults && typeof c.isProjectTrusted === "function" ? [MODEL_DEFAULTS_CAP] : [])],
				...originField(c),
			},
			// The bounded pending list and a dialog can exceed auth's 64 KiB cap. Send them only after ready.
			state: sessionState(c),
		};
	};

	const onViewers = (n: unknown) => {
		const prev = viewers;
		viewers = Math.max(0, Number(n) || 0);
		updateFooter();
		if ((prev > 0) !== (viewers > 0)) shells.refresh();
		if (prev === 0 && viewers > 0) {
			transcript.viewersArrived();
			subagents?.viewersArrived();
		}
	};

	const pairingChangedWarning = "Pi Remote: saved pairing changed; this session is detached. Check the pairing and run /rc on.";

	function stopPairingPoll(): void {
		clearInterval(pairingPoll);
		pairingPoll = undefined;
		attachedConfig = undefined;
		pairingGeneration++;
	}

	async function checkSavedPairing(): Promise<void> {
		const cfg = readConfig();
		if (!attached() || samePairing(isPaired(cfg) ? cfg : undefined, attachedConfig)) return;
		// Same device and token, new transport (http ↔ pinned https): reconnect like after a network drop, so the
		// hub keeps the session (it goes offline briefly). A different device or token is a real re-pair: say `off`.
		const transportOnly = isPaired(cfg) && !!attachedConfig && cfg.deviceId === attachedConfig.deviceId &&
			cfg.token === attachedConfig.token;
		const stopping = detach(transportOnly ? undefined : "off");
		const gen = pairingGeneration;
		await stopping;
		// An explicit attach/detach or session shutdown takes precedence during the Close handshake.
		if (disposed || conn || gen !== pairingGeneration) return;
		const latest = readConfig();
		if (!isPaired(latest) || runState[REMOTE_DETACH_KEY] || terminalExitReceipt || move.active || end.active ||
			releaseGate !== undefined || taking || treeOp?.state === "running") {
			return notify(pairingChangedWarning, "warning");
		}
		attach(latest, true);
	}

	function attach(cfg: PairedConfig, pairingChanged = false): void {
		if (attached() || runState[REMOTE_DETACH_KEY]) return;
		let hub: HubUrl;
		try {
			hub = normalizeHubUrl(cfg.hubUrl, cfg.hubPin);
		} catch (err) {
			lastError = errText(err);
			if (pairingChanged) notify(pairingChangedWarning, "warning");
			else notify(`Pi Remote: ${lastError}`, "error");
			return;
		}
		hubName = cfg.hubName;
		viewers = 0;
		notifiedFatal = false;
		const shouldSendSeen = createSeenGate(() => performance.now());
		let lastTransportWarning: string | undefined;
		let warnedPairingRetry = false;
		const c: HubConnection = new HubConnection({
			url: hub.ws,
			hubPin: hub.hubPin,
			tunnel: hub.tunnelUrl ? { url: hub.tunnelUrl, credentials: { deviceId: cfg.deviceId, token: cfg.token } } : undefined,
			auth: () => buildAuth(cfg),
			onReady: (msg) => {
				if (conn !== c) return;
				pairingChanged = false;
				lastTransportWarning = undefined;
				const name = cleanHubText((msg.hub as { name?: unknown } | undefined)?.name, 100);
				if (name) hubName = name;
				viewers = Math.max(0, Number(msg.viewers) || 0);
				connectedAt = Date.now();
				reportsReplay = Array.isArray(msg.features) && msg.features.includes("stop_replay");
				modelDefaultsEnabled = supportsModelDefaults && Array.isArray(msg.features) && msg.features.includes(MODEL_DEFAULTS_CAP);
				if (ctx && Array.isArray(msg.features) && msg.features.includes(ATTACHMENT_CAP) && supportsAttachments(getAgentDir(), platform)) {
					inbox = new AttachmentInbox(getAgentDir(), ctx.sessionManager.getSessionId(), Date.now, () => attachmentPins.paths([
						...pending.entries().map(entry => entry.text), ...terminalQueue?.texts ?? [], ...stopReplay?.texts ?? [],
					]), attachmentReceipts);
				}
				transcript.negotiateFiles(msg.features, fileStore, ctx && { deviceId: cfg.deviceId, sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd }, inbox);
				sendSnapshot();
				if (ctx && supportsTerminalPresence(ctx.mode, msg.features)) {
					unsubscribePresence = ctx.ui.onTerminalInput((data) => {
						if (shouldSendSeen(data, conn === c && c.ready)) c.send({ t: "seen" });
						return undefined; // Observe without consuming or rewriting pi's input.
					});
				}
				// §11.1: `subs` ops only to a hub that lists the feature.
				if (Array.isArray(msg.features) && msg.features.includes("subagents")) subagents?.start();
				else subagents?.stop();
				if (platform !== "win32") shells.ready(ctx?.sessionManager, msg.features);
				updateFooter();
			},
			onMessage: (msg) => {
				if (conn !== c) return;
				if (msg.t === "viewers") onViewers(msg.n);
				else if (msg.t === "cmd") void handleCmd(c, msg);
			},
			onState: (s, code) => {
				if (conn !== c) return;
				state = s;
				if (c.lastError) lastError = c.lastError;
				const transportError = c.pinError ?? c.tunnelError;
				if (transportError && transportError.message !== lastTransportWarning) {
					lastTransportWarning = transportError.message;
					notify(`Pi Remote: ${lastTransportWarning}`, "warning");
				}
				if (pairingChanged && s === "retrying" && !warnedPairingRetry) {
					warnedPairingRetry = true;
					if (!transportError) notify("Pi Remote: could not connect with the new pairing; retrying.", "warning");
				}
				if (c.stopped) stopPairingPoll();
				if (s !== "connected") {
					inbox?.close();
					inbox = undefined;
					transcript.negotiateFiles(undefined);
					connectedAt = undefined;
					stopPresence();
					subagents?.stop();
					shells.stop();
				}
				if ((code === 4401 || code === 4403 || code === 4426 || (pairingChanged && code === 4409)) && !notifiedFatal) {
					notifiedFatal = true;
					const help = code === 4426 ? "Update the hub or this package." : code === 4409 ? "Check the other connection before running /rc on." : "Pair again with /rc pair.";
					notify(`Pi Remote: ${c.lastError}. ${help}`, "warning");
				}
				updateFooter();
			},
		});
		conn = c;
		attachedConfig = cfg;
		pairingPoll = setInterval(() => void checkSavedPairing(), 1000);
		pairingPoll.unref?.();
		state = "connecting";
		c.start();
	}

	async function detach(bye?: ByeReason): Promise<void> {
		const c = conn;
		conn = undefined;
		stopPairingPoll();
		cancelQueuedTree();
		stopPresence();
		inbox?.close();
		inbox = undefined;
		transcript.stop();
		subagents?.stop();
		shells.stop();
		state = "detached";
		viewers = 0;
		connectedAt = undefined;
		updateFooter();
		if (c) await c.stop(bye);
	}

	// ---------- hub commands (§6.3) ----------
	const quietAttempt = (c: ExtensionContext) => idleCompactionAttempt(c.sessionManager, c.sessionManager.getSessionId());

	function compact(c: ExtensionContext, instructions?: string): Promise<object> {
		if (quietAttempt(c)) return Promise.reject(new Error("compaction already in progress"));
		return activity.requestCompaction((settle) =>
			c.compact({ customInstructions: instructions || undefined, onComplete: () => settle(), onError: (err) => settle(err) }),
		);
	}

	const rename = (raw: string) => {
		const name = cleanHubText(raw.trim(), 200).trim();
		if (!name) throw new Error("name is required");
		pi.setSessionName(name);
		return {};
	};

	function sendPanelPrompt(content: PromptContent, options?: Parameters<ExtensionAPI["sendUserMessage"]>[1], beforeDispatch?: () => void, onDiscard?: () => void): void | Promise<void> {
		// Wait for admission, not Pi's eventual preflight disposition. Older daemons don't advertise this route.
		if (hostedPrompt?.supported) return hostedPrompt.submit(content, options?.deliverAs, beforeDispatch, onDiscard);
		beforeDispatch?.();
		pi.sendUserMessage(content, options);
	}

	async function remotePrompt(c: ExtensionContext, cmd: Any, beforeDispatch?: () => void, onDiscard?: () => void): Promise<object> {
		const ownerPrompt = () => pi.events.emit("remote-control:owner-prompt", { sessionId: c.sessionManager.getSessionId() });
		const decide = (current: ExtensionContext, quiet: boolean) => decideRemotePrompt({
			cmd: cmd ?? {},
			idle: quiet || current.isIdle(),
			compacting: activity.normalCompacting,
			hasModel: !!current.model,
			commands: pi.getCommands(),
		});
		const attempt = activity.normalCompacting ? undefined : quietAttempt(c);
		let d = decide(c, !!attempt);
		if (d.kind === "send" && attempt) {
			await waitForQuietCompaction(attempt.finished, ownerPrompt);
			const current = ctx;
			if (disposed || !current || current.sessionManager !== c.sessionManager || current.sessionManager.getSessionId() !== attempt.sessionId)
				throw new Error("session is closing");
			checkHandoffAdmission();
			if (quietAttempt(current)) throw new Error(COMPACTION_IN_PROGRESS);
			d = decide(current, false);
		}
		switch (d.kind) {
			case "compact":
				return compact(c, d.instructions);
			case "rename":
				return rename(d.name);
			case "error":
				throw new Error(d.error);
			case "send":
				beforeDispatch?.();
				if (!attempt) ownerPrompt();
				await sendPanelPrompt(d.content, d.options, beforeDispatch, onDiscard);
				return {};
		}
	}

	function contextBreakdown(c: ExtensionContext) {
		const comp = (pi.getSettings() as Any)?.compaction ?? {};
		const key = c.model ? `${c.model.provider}/${c.model.id}` : undefined;
		const reserve = (key ? comp.modelOverrides?.[key]?.reserveTokens : undefined) ?? comp.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
		const usage = c.getContextUsage();
		const active = new Set(pi.getActiveTools());
		return buildContextBreakdown({
			usage: usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: round1(usage.percent) } : undefined,
			window: (c.model as Any)?.contextWindow ?? null,
			compaction: { enabled: comp.enabled !== false, reserveTokens: reserve },
			messages: c.sessionManager.buildSessionProjection().messages,
			fallbackSystemPrompt: c.getSystemPrompt(),
			fallbackTools: pi
				.getAllTools()
				.filter((t) => active.has(t.name))
				.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
			entries: c.sessionManager.getEntries(),
		});
	}

	const selectable = (c: ExtensionContext) => selectableModels<Any>(c.scopedModels as Any, () => c.modelRegistry.getAvailable());

	const listedModels = (c: ExtensionContext) => selectable(c).list.filter(m => !m.type || m.type === "chat");

	function modelList(c: ExtensionContext) {
		const cur = c.model;
		return {
			models: listedModels(c)
				.map((m) => ({
					provider: m.provider,
					id: m.id,
					name: m.name ?? m.id,
					reasoning: !!m.reasoning,
					contextWindow: m.contextWindow ?? null,
					current: !!cur && cur.provider === m.provider && cur.id === m.id,
				})),
			thinkingLevels: THINKING_LEVELS,
			thinking: pi.getThinkingLevel(),
		};
	}

	function modelDefaults(c: ExtensionContext, cmd: Any) {
		return modelDefaultsCommand(cmd, {
			openSettings: () => SettingsManager.create(c.cwd, getAgentDir(), { projectTrusted: c.isProjectTrusted() }),
			announced: () => listedModels(c),
			available: () => c.modelRegistry.getAvailable(),
			// Pi's resolver only reads getAvailable; use the same chat catalogue snapshot as this command.
			resolveScope: async (patterns, available) => (await resolveModelScopeWithDiagnostics(patterns,
				{ getAvailable: () => available } as unknown as Parameters<typeof resolveModelScopeWithDiagnostics>[1])).scopedModels,
			thinkingLevels: getSupportedThinkingLevels,
			clampThinking: clampThinkingLevel,
		});
	}

	async function setModel(c: ExtensionContext, cmd: Any): Promise<object> {
		const provider = String(cmd.provider ?? "");
		const id = String(cmd.id ?? "");
		const m = c.modelRegistry.find(provider, id);
		if (!m) throw new Error(`unknown model ${provider}/${id}`);
		const refusal = modelRefusal(m, selectable(c));
		if (refusal) throw new Error(refusal);
		if (!(await pi.setModel(m))) throw new Error(`no credentials configured for ${provider}`);
		return {};
	}

	// ---------- going back and branching (§16.2) ----------
	const treeToken = randomBytes(24).toString("hex");
	let treeSeq = 0;
	/**
	 * The one panel tree operation at a time. It is held until the operation has really settled:
	 * pi's call has returned (or the request was dropped before it ran) and the reply has gone out (or timed out).
	 */
	let treeOp: TreeRequest | undefined;
	/** A `session_tree` snapshot (or one after an unexpected landing) waits until the operation is released. */
	let snapshotOwed = false;
	/** Fork admission (§16.2): the last `input` and the last finished turn. */
	let lastInputAt: number | undefined;
	let lastSettledAt: number | undefined;

	const sessionSaved = (c: ExtensionContext) => {
		const file = c.sessionManager.getSessionFile();
		return !!file && existsSync(file);
	};
	/** fork: pi reads the session file and writes the new one next to it; it exits in the terminal if that fails. */
	const forkWritable = (c: ExtensionContext) => {
		const file = c.sessionManager.getSessionFile();
		if (!file) return false;
		try {
			accessSync(file, fsConstants.R_OK);
			accessSync(dirname(file), fsConstants.W_OK);
			accessSync(c.sessionManager.getSessionDir(), fsConstants.W_OK);
			return true;
		} catch {
			return false;
		}
	};
	const checkFor = (c: ExtensionContext, op: RewindOp, entryId: unknown) =>
		checkRewind({
			op,
			entryId,
			idle: c.isIdle(),
			compacting: activity.compacting,
			pendingMessages: c.hasPendingMessages(),
			entries: c.sessionManager.getEntries(),
			branch: c.sessionManager.getBranch(),
			saved: sessionSaved(c),
		});
	const treeCommandName = () => treeInvocationName(pi.getCommands() as CommandListing[], OWN_FILE, (a, b) => samePath(a, b, platform));

	function cloneLeaf(c: ExtensionContext): string {
		if (!handoffIdle(c) || c.hasPendingMessages() || activity.waiting || prompts.ownPanelOpen) throw new Error("busy");
		const sm = c.sessionManager;
		const leaf = sm.getLeafId();
		// Setup entries advance pi's leaf but don't constitute a conversation or create a session file.
		if (!leaf || (!sessionSaved(c) && !sm.getEntries().some(e => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant")))) {
			throw new Error("empty");
		}
		return leaf;
	}

	/** Releases the operation once pi's call has settled and its reply has gone out; then the owed snapshot. */
	function releaseTree(req: TreeRequest): void {
		if (req.state !== "settled" || !req.replied || treeOp !== req) return;
		treeOp = undefined;
		if (snapshotOwed) {
			snapshotOwed = false;
			sendSnapshot();
		}
	}

	/** A queued request can no longer run (detach, shutdown): it is dropped and answered now if its socket is current. */
	function cancelQueuedTree(): void {
		const req = treeOp;
		if (!req || req.state !== "queued") return;
		req.state = "settled";
		clearTimeout(req.timer);
		if (!req.replied && req.conn.gen === req.gen) req.conn.send({ t: "reply", reqId: req.reqId, ok: false, error: "session is closing" });
		req.replied = true;
		req.resolve(REPLIED);
		releaseTree(req);
	}

	/** Takes the operation slot and asks pi to run the hidden command; the promise is the socket reply's data. */
	function startTree(op: TreeOp, entryId: string, name: string, via: CmdOrigin): Promise<object | typeof REPLIED> {
		const seq = ++treeSeq;
		let resolve!: (data: object | typeof REPLIED) => void;
		let reject!: (err: Error) => void;
		const answer = new Promise<object | typeof REPLIED>((ok, bad) => {
			resolve = ok;
			reject = bad;
		});
		const req: TreeRequest = {
			seq,
			op,
			entryId,
			conn: via.conn,
			gen: via.conn.gen,
			reqId: via.reqId,
			admittedAt: Date.now(),
			state: "queued",
			replied: false,
			resolve,
			reject,
			timer: setTimeout(() => {
				// A request pi has not started yet never runs; one that runs keeps the slot until it settles.
				if (req.state === "queued") req.state = "settled";
				reject(new Error(TREE_TIMEOUT));
			}, TREE_TIMEOUT_MS),
			...(op === "fork" || op === "clone" ? { fork: { calling: false, claimed: false, refused: false } } : {}),
		};
		req.timer.unref?.();
		treeOp = req;
		via.after.push(() => {
			req.replied = true;
			releaseTree(req);
		});
		pi.sendUserMessage(treeCommandText(name, treeToken, { op, seq, entryId }), { expandPromptTemplates: true });
		return answer;
	}

	/** The hidden command's work, with the command context only a command handler gets; returns the reply data. */
	async function treeHandler(req: TreeRequest, c: ExtensionCommandContext): Promise<object | typeof REPLIED> {
		// Checked again: the state may have changed since the socket command, and in the terminal a fork that
		// throws makes pi exit.
		if (req.op === "clone") {
			if (cloneLeaf(c) !== req.entryId) throw new Error("busy");
			return forkTree(req, c, "at");
		}
		const check = checkFor(c, req.op, req.entryId);
		if (!check.ok) throw new Error(check.error);
		const sm = c.sessionManager;
		if (req.op === "fork") {
			req.fork!.reply = messageReply(check.entry.message, undefined, !!inbox);
			return forkTree(req, c, "before");
		}
		const move = req.op === "rewind" ? rewindMove(check.entry, sm.getLeafId()) : navigateMove(check.target!);
		if ("error" in move) throw new Error(move.error);
		const r = await c.navigateTree(move.target, { summarize: false });
		if (r.cancelled) throw new Error(TREE_CANCELLED);
		if ((c.sessionManager.getLeafId() ?? null) !== move.expected) {
			snapshotOwed = true;
			throw new Error(REWIND_ERRORS.landedElsewhere);
		}
		return move.replyFrom ? messageReply(move.replyFrom.message, undefined, !!inbox) : {};
	}

	async function forkTree(req: TreeRequest, c: ExtensionCommandContext, position: "at" | "before"): Promise<typeof REPLIED> {
		if (c.sessionManager.getSessionFile() && !forkWritable(c)) throw new Error(REWIND_ERRORS.notWritable);
		const fork = req.fork!;
		fork.calling = true;
		const r = await c.fork(req.entryId, { position });
		if (r.cancelled) throw new Error(fork.refused ? (req.op === "clone" ? "busy" : REWIND_ERRORS.busy) : TREE_CANCELLED);
		// The session was replaced: the new instance answers (§16.2).
		if (!disposed) throw new Error(TREE_CANCELLED);
		return REPLIED;
	}

	async function rewindCommand(c: ExtensionContext, cmd: Any, via: CmdOrigin): Promise<object | typeof REPLIED> {
		const op = cmd.t as RewindOp;
		if (op !== "versions" && treeOp) throw new Error(REWIND_ERRORS.stillWorking);
		const check = checkFor(c, op, cmd.entryId);
		if (!check.ok) throw new Error(check.error);
		if (op === "versions") return { versions: listVersions(check.entry, c.sessionManager.getEntries()) };
		if (op === "fork" && !forkWritable(c)) throw new Error(REWIND_ERRORS.notWritable);
		const name = treeCommandName();
		if (!name) throw new Error(REWIND_ERRORS.noCommand);
		return startTree(op, check.entry.id, name, via);
	}

	/** The socket and request a hub command came on, and work to do once its reply is sent. */
	type CmdOrigin = { conn: HubConnection; reqId: unknown; after: ((sent: boolean) => void)[] };

	async function runCmd(cmd: Any, via: CmdOrigin): Promise<object | typeof REPLIED> {
		const c = ctx;
		if (!c || disposed) throw new Error("session is closing");
		if (cmd?.t === "attachment_cancel") { await inbox?.cancel(cmd.upload); return {}; }
		if (cmd?.t === "attachment_receipt" && via.conn === conn) {
			return (inbox && attachmentReceipts?.answer(cmd.upload, cmd.receipt)) ?? { state: "unavailable" };
		}
		if (releaseGate?.idle) throw new Error("busy");
		// Passive transfers and dialog answers can finish while this session is waiting to Move or End.
		if (cmd?.t === "file_stat") return transcript.statFile(cmd);
		if (cmd?.t === "file_read") return transcript.readFileChunk(cmd, fileStore ? getAgentDir : undefined);
		if (cmd?.t === "dialog_answer") return dialogs.answer(cmd);
		if (cmd?.t === "detach" || cmd?.t === "end") {
			if (!supportsTerminalControls(c)) throw new Error("not_available");
			if (cmd.t === "detach") {
				if (end.active) throw new Error("busy");
				via.after.push(sent => {
					if (!sent || via.conn !== conn) return;
					runState[REMOTE_DETACH_KEY] = true;
					void detach("detach");
					notify(DETACH_RECEIPT);
				});
			} else {
				checkHandoffAdmission();
				const accept = end.prepare();
				via.after.push(sent => accept(sent && via.conn === conn));
			}
			return {};
		}
		if (cmd?.t === "move") {
			const accept = await prepareMove(c);
			via.after.push(sent => accept(sent && via.conn === conn));
			return {};
		}
		checkHandoffAdmission(PASSIVE_COMMANDS.has(cmd?.t));
		if (SUB_COMMANDS.has(cmd?.t)) {
			if (!subagents?.active) throw new Error(NOT_AVAILABLE);
			return subagents.command(cmd);
		}
		if (REWIND_COMMANDS.has(cmd?.t)) return rewindCommand(c, cmd, via);
		switch (cmd?.t) {
			case "clone": {
				if (treeOp) throw new Error("busy");
				const leaf = cloneLeaf(c);
				const name = treeCommandName();
				if (!name) throw new Error(REWIND_ERRORS.noCommand);
				return startTree("clone", leaf, name, via);
			}
			case "shell_get":
			case "shell_stop":
			case "shell_background":
				return shells.command(c.sessionManager, cmd);
			case "attachment_begin":
			case "attachment_chunk":
			case "attachment_send": {
				const store = inbox;
				if (!store || via.conn !== conn) throw new Error("Attachment uploads are not available on this connection.");
				try {
					if (cmd.t === "attachment_begin") return await store.begin(cmd.upload, cmd.files, cmd.receipt);
					else if (cmd.t === "attachment_chunk") await store.chunk(cmd.upload, cmd.index, cmd.offset, cmd.b64);
					else {
						if (treeOp) throw new Error(REWIND_ERRORS.stillWorking);
						await store.send(cmd.upload, cmd, async (text, check) => {
							const references = text.slice(cmd.text.length);
							try {
								await remotePrompt(c, { text, images: cmd.images, mode: cmd.mode }, () => {
									check();
									if (treeOp || via.conn !== conn || ctx?.sessionManager !== c.sessionManager) throw new Error("session is closing");
									checkHandoffAdmission();
									attachmentPins.dispatching(references);
								}, () => {
									// Pi's input event has no RPC id. Leave any shadow waiter pinned.
									attachmentPins.refused(references);
								});
							} catch (error) { attachmentPins.refused(references); throw error; }
						});
					}
				} catch (error) {
					await store.cancel(cmd.upload);
					throw error;
				}
				return {};
			}
			case "prompt":
				// §16.2: no prompt from the panel while a tree operation has not finished.
				if (treeOp) throw new Error(REWIND_ERRORS.stillWorking);
				return remotePrompt(c, cmd);
			case "abort": {
				if (reportsReplay && via.conn === conn && typeof cmd.replay === "string" && /^[0-9a-f]{32}$/.test(cmd.replay) && !c.isIdle() && !activity.compacting && c.hasPendingMessages()) {
					requestedReplay ??= cmd.replay;
				}
				const finish = c.mode === "tui" && !c.isIdle() && !activity.compacting && c.hasPendingMessages() ? snapshotTerminalStop(c) : undefined;
				c.abort();
				finish?.();
				return {};
			}
			case "compact":
				return compact(c, typeof cmd.instructions === "string" ? cmd.instructions : undefined);
			case "get_model_defaults":
			case "set_default_model":
			case "set_default_thinking":
				if (!modelDefaultsEnabled || via.conn !== conn || typeof c.isProjectTrusted !== "function") throw new Error("not_available");
				return modelDefaults(c, cmd);
			case "set_model":
				return setModel(c, cmd);
			case "set_thinking":
				if (!THINKING_LEVELS.includes(cmd.level)) throw new Error(`unknown thinking level ${cmd.level}`);
				pi.setThinkingLevel(cmd.level);
				return {};
			case "rename":
				return rename(typeof cmd.name === "string" ? cmd.name : "");
			case "get_context":
				return contextBreakdown(c);
			case "get_models":
				return modelList(c);
			case "get_commands":
				return { commands: remoteCommandList(pi.getCommands()) };
			default:
				throw new Error(`unknown command ${cmd?.t}`);
		}
	}

	// Every cmd gets exactly one reply, on the socket it arrived on.
	async function handleCmd(c: HubConnection, msg: Any): Promise<void> {
		const gen = c.gen;
		const via: CmdOrigin = { conn: c, reqId: msg.reqId, after: [] };
		let reply: object | undefined;
		if (holdPoll) sendHosted({ t: HOSTED_ACTIVITY });
		const track = !!holdPoll && !releaseGate?.idle;
		if (track) {
			hostedCommands++;
			reportHolds();
		}
		try {
			const data = await runCmd(msg.cmd, via);
			if (data !== REPLIED) reply = { t: "reply", reqId: msg.reqId, ok: true, data: data ?? {} };
		} catch (err) {
			reply = { t: "reply", reqId: msg.reqId, ok: false, error: errText(err) };
		} finally {
			if (track) {
				hostedCommands--;
				reportHolds();
			}
		}
		const sent = !!reply && c.gen === gen && c.send(reply);
		for (const fn of via.after) fn(sent);
	}

	// ---------- pi events → ops (§8.5) ----------
	pi.on("session_start", async (e, c) => {
		ctx = c;
		attachmentReceipts = AttachmentReceipts.forSession(c.sessionManager.getSessionId(), e.reason === "reload");
		disposed = false;
		if (supportsTerminalControls(c) || (hosted && c.mode === "rpc")) {
			unwrapNotices?.();
			unwrapNotices = wrapNotices(VERSION, () => c.ui, (level, text) => {
				const clean = cleanNotice(text);
				if (clean) transcript.notice(level, clean);
			});
		}
		if (supportsTerminalControls(c)) {
			unwrapTerminalDialogs = wrapTerminalDialogs(VERSION, () => c.ui, dialogs, () => prompts.ownPanelOpen,
				() => console.warn("Pi Remote: could not wrap pi's terminal dialogs; answer them in the terminal."));
		} else if (hosted && c.mode === "rpc" && process.connected) {
			hostedDialogs = new HostedDialogs(dialogs, sendHosted, () => prompts.ownPanelOpen,
				title => transcript.note("A dialog was cancelled", cleanHubText(title, 200)));
			process.on("message", onHostedDialog);
			process.once("disconnect", closeHostedDialogs);
		}
		if (platform !== "win32") {
			// RPC in Pi 1.8 can answer a queued get_state while a requested shutdown is
			// disposing. A hosted conflict must not be reported as a successful start.
			const refuseHosted = () => process.exit(1);
			live = new LiveSession({
				dir: getAgentDir(),
				session: () => {
					const file = c.sessionManager.getSessionFile();
					if (file) return { sessionId: c.sessionManager.getSessionId(), file, cwd: c.cwd, mode: c.mode, name: c.sessionManager.getSessionName() };
				},
				move: async identity => {
					if (!ctx) throw new Error("not_available");
					return prepareMove(ctx, identity);
				},
				conflict: ({ pid, mode }) => {
					if (hosted) refuseHosted();
					else if (c.mode === "tui") {
						const where = mode === "rpc" ? "in pi-rc" : "elsewhere";
						const who = Number.isSafeInteger(pid) ? ` (pid ${pid})` : "";
						const take = mode === "rpc" ? " Use /rc take to bring it here." : "";
						c.ui.notify(`This session is also open ${where}${who}.${take}`, "warning");
					}
				},
				failed: () => {
					if (hosted) refuseHosted();
					else if (c.mode === "tui") c.ui.notify("Pi Remote: could not mark this session as open.", "warning");
				},
			});
			await live.start();
		}
		if (hosted && c.mode === "rpc" && process.connected) process.on("message", onReleaseRequest);
		if (supportsTerminalControls(c)) unsubscribeHandoffInput = c.ui.onTerminalInput(data => {
			if (terminalExitReceipt) return { consume: true };
			if (isTerminalPresenceInput(data)) move.cancel();
			const current = ctx;
			if (current?.hasPendingMessages()) {
				const keys = getKeybindings();
				// Observe the native action rather than consuming it; stock dialogs can handle Esc themselves.
				if (keys.matches(data, "app.interrupt") && !current.isIdle() && !activity.compacting && !activity.waiting && !prompts.ownPanelOpen) {
					queueMicrotask(snapshotTerminalStop(current));
				} else if (keys.matches(data, "app.message.dequeue")) {
					queueMicrotask(() => { if (!disposed) sendState(pending.reconcile(current.hasPendingMessages())); });
				}
			}
			return undefined;
		});
		let parked: ParkedFork | undefined;
		if (e.reason === "fork") {
			// §16.1: the origin the old instance recorded, kept in this session (never in model context) and bound
			// to it, since pi copies entries into later forks. An in-memory clone has no previous session file.
			const oldFile = e.previousSessionFile ?? null;
			const origin = oldFile ? validOrigin(forkOrigins().get(oldFile)) : undefined;
			if (oldFile) forkOrigins().delete(oldFile);
			if (origin) {
				try {
					pi.appendEntry(ORIGIN_ENTRY, { ...origin, forSession: c.sessionManager.getSessionId() } satisfies OriginRecord);
				} catch (err) {
					lastError = `could not record the fork origin: ${errText(err)}`;
				}
			}
			parked = parkedForks().get(oldFile);
			parkedForks().delete(oldFile);
			if (parked) clearTimeout(parked.timer);
		}
		activity.running = !c.isIdle();
		if (hostedHolds && c.mode === "rpc" && process.connected) {
			// Native queue changes have no extension hook; the subagents provider is also a getter only.
			holdPoll = setInterval(() => reportHolds(true), 1000);
			holdPoll.unref();
			bindShellHold();
			hostedPrompt = new HostedPromptClient(process);
			await hostedPrompt.connect();
		}
		transcript.markSeen(c.sessionManager.getBranch());
		const cfg = readConfig();
		if (isPaired(cfg)) enableFileTool(c);
		const attachInput = {
			env: process.env.PI_RC,
			takeover: hosted && process.env.PI_RC_TAKEOVER === "1",
			subagentChild,
			paired: isPaired(cfg),
			mode: c.mode,
			sessionChoice: latestRcChoice(c.sessionManager.getBranch()),
			flag: pi.getFlag("rc") === true,
			autoEnable: cfg.autoEnable,
		};
		// A branch made from the panel attaches even when the copied history holds no `/rc on` (§16.2).
		if (parked?.attach && !attachInput.takeover && attachInput.sessionChoice !== true && decideAttach({ ...attachInput, sessionChoice: true })) {
			try {
				setChoice(true);
				attachInput.sessionChoice = true;
			} catch (err) {
				lastError = `could not record the /rc choice: ${errText(err)}`;
			}
		}
		if (decideAttach(attachInput)) attach(cfg as PairedConfig);
		if (parked) {
			const p = parked;
			if (p.reqId !== undefined && p.conn && p.conn.gen === p.gen) {
				p.conn.send({ t: "reply", reqId: p.reqId, ok: true, data: p.reply ? { ...p.reply, sessionId: c.sessionManager.getSessionId() } : {} });
			}
			void p.conn?.stop("shutdown");
		}
	});

	pi.on("session_before_fork", (e, c) => {
		if (disposed) return;
		const req = treeOp;
		const fork = req?.state === "running" ? req.fork : undefined;
		// Any other fork while the panel's is under way, from the terminal or anywhere, is cancelled (§16.2).
		if (fork?.claimed) return { cancel: true };
		const position = req?.op === "clone" ? "at" : "before";
		if (fork?.calling && e.entryId === req!.entryId && (e.position ?? "before") === position) {
			fork.claimed = true;
			// Checked again inside pi's own before-fork step: nothing may have started since it was asked for.
			const refusal = forkAdmissionRefusal({
				idle: c.isIdle(),
				compacting: activity.compacting,
				pendingMessages: c.hasPendingMessages(),
				admittedAt: req!.admittedAt,
				lastInputAt,
				lastSettledAt,
			});
			if (refusal || (req?.op === "clone" && (activity.waiting || prompts.ownPanelOpen || c.sessionManager.getLeafId() !== req.entryId))) {
				fork.refused = true;
				return { cancel: true };
			}
		}
		const file = c.sessionManager.getSessionFile();
		if (file) forkOrigins().set(file, { sessionId: c.sessionManager.getSessionId(), entryId: e.entryId });
	});

	/** Hands a claimed panel fork to the new session's instance; answered with an error if none takes it in time. */
	function parkFork(file: string | null, req: TreeRequest, cn: HubConnection | undefined): void {
		const answerable = !req.replied && !!cn && cn === req.conn && cn.gen === req.gen;
		req.replied = true;
		const parked: ParkedFork = {
			conn: cn,
			gen: cn?.gen ?? 0,
			reqId: answerable ? req.reqId : undefined,
			reply: req.fork?.reply,
			attach: !!cn,
			timer: setTimeout(() => {
				if (parkedForks().get(file) !== parked) return;
				parkedForks().delete(file);
				if (parked.reqId !== undefined && cn && cn.gen === parked.gen) {
					cn.send({ t: "reply", reqId: parked.reqId, ok: false, error: REWIND_ERRORS.forkNotStarted });
				}
				void cn?.stop("shutdown");
			}, PARKED_FORK_MS),
		};
		parked.timer.unref?.();
		parkedForks().set(file, parked);
	}

	pi.on("session_shutdown", async (e, c) => {
		if (disposed) return;
		if (e.reason === "reload") attachmentReceipts?.preserveForReload(c.sessionManager.getSessionId());
		const cn = conn;
		conn = undefined;
		const bye = releaseGate?.committed ? (sessionFileExists(c.sessionManager.getSessionFile()) ? "idle" : "off")
			: e.reason === "quit" ? "quit" : "shutdown";
		clearInterval(holdPoll);
		holdPoll = undefined;
		hostedPrompt?.close();
		hostedPrompt = undefined;
		offShellView?.();
		offShellView = undefined;
		subagentHolds?.stop();
		stopPairingPoll();
		cancelQueuedTree();
		// Only the panel's own (claimed) fork is answered, by the new instance once the new session exists.
		const req = treeOp;
		const file = c.sessionManager.getSessionFile() ?? null;
		const forked = e.reason === "fork" && !!req?.fork?.claimed && !req.fork.refused;
		if (forked) parkFork(file, req!, cn);
		move.cancel("not_available");
		end.cancel();
		process.off("message", onReleaseRequest);
		process.off("message", onHostedDialog);
		process.off("disconnect", closeHostedDialogs);
		closeHostedDialogs();
		unwrapTerminalDialogs?.();
		unwrapTerminalDialogs = undefined;
		unwrapNotices?.();
		unwrapNotices = undefined;
		unsubscribeHandoffInput?.();
		unsubscribeHandoffInput = undefined;
		if (terminalExitReceipt) process.stdout.write(`\n${terminalExitReceipt}\n`); // Normal TUI shutdown has restored the terminal.
		const closeLive = live?.close();
		live = undefined;
		stopPresence();
		inbox?.close();
		inbox = undefined;
		transcript.stop();
		subagents?.endSession();
		shells.stop();
		stopBashPoll();
		try {
			if (cn) c.ui.setStatus("rc", undefined);
		} catch {}
		disposed = true;
		ctx = undefined;
		await Promise.all([closeLive, cn && !forked ? cn.stop(bye) : undefined]);
	});

	pi.on("session_before_compact", (e, c) => {
		if (disposed) return;
		ctx = c;
		const attempt = quietAttempt(c);
		if (attempt && e.reason === "manual" && attempt.requestId === e.customInstructions) {
			activity.quietCompactionStart(attempt.requestId);
			reportHolds();
			void attempt.finished.then(() => {
				activity.quietCompactionEnd(attempt.requestId);
				reportHolds();
			});
			return;
		}
		sendState(activity.compactionStart());
	});
	pi.on("session_compact_failed", (e, c) => {
		if (disposed) return;
		ctx = c;
		const r = activity.compactionFailed(e.errorMessage);
		if (r.note) transcript.note("Compaction failed", r.note);
		if (r.state) sendState(r.state);
	});
	pi.on("session_compact", (_e, c) => {
		if (disposed) return;
		ctx = c;
		activity.compactionEnd();
		if (holdPoll) setImmediate(reportHolds);
		// The snapshot's full state carries the restored status.
		sendSnapshot();
	});
	pi.events.on(IDLE_COMPACTION_COMMITTED, event => {
		const c = ctx;
		if (!c || disposed || !event || typeof event !== "object" || !("sessionId" in event) || !("requestId" in event) ||
			!("text" in event) || typeof event.text !== "string" || typeof event.requestId !== "string" ||
			event.sessionId !== c.sessionManager.getSessionId() || event.requestId !== quietAttempt(c)?.requestId) return;
		const text = event.text;
		transcript.whenSent(() => transcript.note("Idle compaction", text));
	});
	pi.on("session_tree", (_e, c) => {
		if (disposed) return;
		ctx = c;
		transcript.branchChanged();
		// During a panel operation the snapshot follows its reply (§16.2).
		if (treeOp) snapshotOwed = true;
		else sendSnapshot();
		subagents?.branchChanged();
	});

	pi.on("agent_start", (_e, c) => {
		if (disposed) return;
		ctx = c;
		// A new run emits its trigger before polling the queue; a continuation has no trigger.
		firstRunMessage = !activity.running;
		sendState(activity.agentStart());
	});
	pi.on("agent_settled", async (e, c) => {
		if (disposed) return;
		ctx = c;
		lastSettledAt = Date.now();
		const queue = pending.reconcile(c.hasPendingMessages());
		const fields = activity.agentSettled();
		attachmentPins.settled();
		transcript.settled();
		scanAppended();
		// §8.5: the settled state always carries `queued`.
		if (ready()) sendState({ ...fields, queued: pending.queued, ...queue, context: contextInfo(c) });
		else reportHolds();

		if (stopReplay) {
			if (!e.aborted && !stopReplay.answered) waitingNotSent(c, stopReplay.texts);
			stopReplay = undefined;
		}
		const terminal = terminalQueue;
		const replayReceipt = requestedReplay;
		requestedReplay = undefined;
		terminalQueue = undefined;
		if (!e.aborted) {
			if (terminal) waitingNotSent(c, terminal.texts);
			return;
		}
		if (terminal) replayQueue(c, terminal, replayReceipt);
		else if (hosted && c.mode === "rpc" && c.hasPendingMessages()) {
			clearingHostedQueue = true;
			try {
				const cleared = await takeHostedQueue(() => clearHostedQueue(process), pending.entries(), texts => waitingNotSent(c, texts));
				if (disposed) return;
				sendState(pending.reconcile(c.hasPendingMessages()));
				replayQueue(c, cleared, replayReceipt);
			} finally {
				clearingHostedQueue = false;
				reportHolds();
			}
		}
	});
	pi.on("turn_end", (e, c) => {
		if (disposed) return;
		ctx = c;
		const queued = pending.reconcile(c.hasPendingMessages());
		scanAppended();
		transcript.finishToolBatch(e.messageEntryId, e.toolResultEntryIds);
		if (ready()) sendState({ ...queued, context: contextInfo(c) });
	});
	pi.on("user_bash", (_e, c) => {
		if (disposed) return;
		ctx = c;
		bashPending++;
		bashDeadline = Date.now() + BASH_POLL_MAX_MS;
		if (!bashPoll) {
			bashPoll = setInterval(scanAppended, BASH_POLL_MS);
			bashPoll.unref?.();
		}
	});
	pi.on("ui_prompt_start", (e, c) => {
		if (disposed) return;
		move.cancel();
		ctx = c;
		const next = prompts.start(e.kind, e.title);
		if (next) sendState(activity.promptStart(next));
		else reportHolds();
	});
	pi.on("ui_prompt_end", (_e, c) => {
		if (disposed) return;
		ctx = c;
		if (prompts.end()) sendState(activity.promptEnd());
		else reportHolds();
	});
	pi.on("model_select", (_e, c) => {
		if (disposed) return;
		ctx = c;
		// The context window changes with the model.
		if (ready()) sendState({ model: modelInfo(c), context: contextInfo(c) });
	});
	pi.on("thinking_level_select", (e, c) => {
		if (disposed) return;
		ctx = c;
		sendState({ thinking: e.level });
	});
	pi.on("session_info_changed", (e, c) => {
		if (disposed) return;
		ctx = c;
		if (!ready()) return;
		lastTitle = titleOf(c);
		sendState({ name: e.name ?? null, title: lastTitle });
	});
	pi.on("input", (e, c) => {
		// The hidden command's text reaches here only when pi did not run it as a command: it must never become a
		// prompt (it carries the token), whatever name it was sent under.
		if (isTreeCommandText(e.text)) return { action: "handled" };
		if (terminalExitReceipt || releaseGate !== undefined) return { action: "handled" };
		if (disposed) return;
		ctx = c;
		if (e.source === "interactive") move.cancel();
		lastInputAt = Date.now();
		if (holdPoll) sendHosted({ t: HOSTED_ACTIVITY });
		const command = e.streamingBehavior && e.text.startsWith("/") ? piCommandName(e.text) : undefined;
		const source = command && pi.getCommands().find(info => info.name === command)?.source;
		sendState(pending.input(e.text, e.streamingBehavior, e.images, source === "skill" || source === "prompt" ? source : undefined));
		if (e.streamingBehavior) attachmentPins.queued(e.text);
	});

	pi.on("message_start", (e, c) => {
		if (disposed) return;
		ctx = c;
		const m = e.message as Any;
		const startingUserPrompt = firstRunMessage && m.role === "user";
		if (m.role !== "system") firstRunMessage = false;
		if (m.role === "assistant") transcript.messageStart(m);
		else if (m.role === "user") {
			const text = contentText(m.content);
			attachmentPins.delivered(text);
			if (reportsReplay && stopReplay?.receipt && stopReplay.texts.join("\n\n") === text) {
				send({ t: "replayed", replay: stopReplay.receipt });
				stopReplay.receipt = undefined;
			}
			sendState(pending.delivered(text, c.hasPendingMessages(), startingUserPrompt));
		}
	});

	pi.on("message_update", (e, c) => {
		if (disposed) return;
		ctx = c;
		transcript.messageUpdate(e.message, e.assistantMessageEvent);
	});

	pi.on("message_end", (e, c) => {
		if (disposed) return;
		ctx = c;
		if (live && !live.marked) setImmediate(() => { void live?.check(); });
		const m = e.message as Any;
		if (stopReplay && m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted") stopReplay.answered = true;
		transcript.messageEnd(m);
		// Custom messages are persisted right after this handler; pick them up as entries.
		if (m.role === "custom") {
			setTimeout(scanAppended, 0);
			subagents?.appended();
		}
		if (m.role === "user" && ready()) {
			const title = titleOf(c, contentText(m.content));
			if (title !== lastTitle) {
				lastTitle = title;
				sendState({ title });
			}
		}
	});

	pi.on("tool_execution_start", (e, c) => {
		if (disposed) return;
		if (["bash", "subagent", "subagent_supervisor"].includes(e.toolName)) blockingTools.add(e.toolCallId);
		if (e.parentToolCallId) return;
		ctx = c;
		transcript.toolStart(e.toolCallId, e.toolName);
		subagents?.toolStart(e.toolCallId, e.toolName, e.args);
	});
	pi.on("tool_result", (e) => {
		if (disposed || e.parentToolCallId) return;
		transcript.toolResult(e.toolCallId, e.input?.path);
	});
	pi.on("tool_execution_update", (e, c) => {
		if (disposed || e.parentToolCallId) return;
		ctx = c;
		transcript.toolUpdate(e.toolCallId, e.partialResult, e.toolName);
		subagents?.toolUpdate(e.toolCallId, e.toolName, e.partialResult);
	});
	pi.on("tool_execution_end", (e, c) => {
		blockingTools.delete(e.toolCallId);
		if (disposed || e.parentToolCallId) return;
		ctx = c;
		transcript.toolEnd(e.toolCallId, e.result, e.isError, e.durationMs, e.toolName);
		subagents?.toolEnd(e.toolCallId, e.toolName);
	});

	// ---------- /rc ----------
	const info = (): StatusInfo => {
		const cfg = readConfig();
		const active = attachedConfig ?? cfg;
		const c = ctx;
		return {
			paired: isPaired(active),
			state,
			hubName: (attachedConfig && hubName) || active.hubName,
			hubUrl: active.hubUrl,
			hubPin: active.hubPin,
			deviceName: active.deviceName,
			deviceId: active.deviceId,
			title: c ? titleOf(c) : "?",
			sessionId: c?.sessionManager.getSessionId() ?? "?",
			viewers,
			autoEnable: cfg.autoEnable,
			lastError,
			connectedAt,
			now: Date.now(),
			agents: subagents?.active ? agentsStatusLine(subagents.value) : undefined,
		};
	};

	const setChoice = (enabled: boolean) => pi.appendEntry("rc", { enabled });

	/** `/rc on`, bare `/rc` and pairing attach only in `tui` and `rpc` sessions (§8.3). */
	const canAttach = (c: ExtensionContext) => ATTACH_MODES.includes(c.mode);
	const ONLY_INTERACTIVE = "Pi Remote: only interactive (tui) and RPC sessions can attach.";
	const NEED_HUB = "a hub URL is needed; use /rc pair <url> <code>";

	async function pair(c: ExtensionCommandContext, urlArg: string | undefined, code: string): Promise<void> {
		const cfg = readConfig();
		const rawUrl = urlArg ?? cfg.hubUrl;
		if (!rawUrl) throw new Error(NEED_HUB);
		const hub = normalizeHubUrl(rawUrl, urlArg === undefined ? cfg.hubPin : undefined);
		const deviceName = hostname();
		const paired = await requestPairing(hub, { code, name: deviceName, platform, user: userName(platform), piVersion: VERSION });
		if (conn) await detach("off");
		const next: PairedConfig = {
			version: 1,
			hubUrl: hub.base,
			hubPin: hub.hubPin,
			hubName: paired.hubName,
			deviceId: paired.deviceId,
			deviceName,
			token: paired.token,
			pairedAt: Date.now(),
			autoEnable: cfg.autoEnable,
		};
		saveConfig(configFile(), next);
		enableFileTool(c);
		lastError = undefined;
		hubName = undefined;
		const label = `Pi Remote: paired with ${next.hubName ?? hub.base} as ${deviceName}.`;
		if (!canAttach(c)) return c.ui.notify(label, "info");
		if (runState[REMOTE_DETACH_KEY]) return c.ui.notify(`${label} ${DETACH_RECEIPT}`, "info");
		setChoice(true);
		attach(next);
		c.ui.notify(`${label} This session is attached.`, "info");
	}

	async function unpair(c: ExtensionCommandContext): Promise<void> {
		const cfg = readConfig();
		if (!isPaired(cfg)) return c.ui.notify("Pi Remote: this device is not paired.", "info");
		const ok = await prompts.ownPanel(() => c.ui.confirm("Unpair this device?", `Forget the Pi Remote credentials for ${hubLabel(cfg)}.`));
		if (!ok) return;
		// Detach first so the hub's 4403 for our own socket does not read as a revocation.
		await detach("off");
		let revoked = false;
		let transportWarning: string | undefined;
		try {
			revoked = await requestUnpair(normalizeHubUrl(cfg.hubUrl, cfg.hubPin), { deviceId: cfg.deviceId, token: cfg.token });
		} catch (err) {
			if (err instanceof HubPinMismatchError || err instanceof HubTunnelError) transportWarning = err.message;
		}
		saveConfig(configFile(), withoutCredentials(cfg));
		if (fileToolRegistered) pi.setActiveTools(pi.getActiveTools().filter(name => name !== "send_file"));
		hubName = undefined;
		lastError = transportWarning;
		c.ui.notify(
			revoked
				? "Pi Remote: device unpaired and local credentials deleted."
				: `Pi Remote: local credentials deleted. ${transportWarning ? `${transportWarning} ` : ""}The hub could not confirm; remove the device in Home Assistant → Pi → Devices.`,
			transportWarning ? "warning" : "info",
		);
	}

	async function settingsPanel(c: ExtensionCommandContext): Promise<void> {
		if (c.mode !== "tui") return c.ui.notify(formatStatus(info()), "info");
		const cfg0 = readConfig();
		const header = oneLineStatus(info());
		// Our own panel is a terminal dialog too, but not one the browser should report as `waiting`.
		await prompts.ownPanel(() => showSettingsPanel(c, cfg0, header));
	}

	function showSettingsPanel(c: ExtensionCommandContext, cfg0: RcConfig, header: string): Promise<undefined> {
		return c.ui.custom<undefined>((tui, theme, _kb, done) => {
			const items: SettingItem[] = [
				{
					id: "auto",
					label: "Enable on new sessions",
					description: "Attach every new interactive session to the hub automatically",
					currentValue: cfg0.autoEnable ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "session",
					label: "This session",
					description: "Attach this session to the hub now (remembered in the session)",
					currentValue: attached() ? "on" : "off",
					values: ["on", "off"],
				},
			];
			const container = new Container();
			container.addChild({ render: () => [theme.fg("accent", theme.bold("Pi Remote")), theme.fg("dim", header), ""], invalidate() {} });
			const list = new SettingsList(
				items,
				items.length + 2,
				getSettingsListTheme(),
				(id, value) => {
					const on = value === "on";
					if (id === "auto") {
						saveConfig(configFile(), { ...readConfig(), autoEnable: on });
					} else if (on) {
						const cfg = readConfig();
						if (runState[REMOTE_DETACH_KEY]) {
							list.updateValue("session", "off");
							c.ui.notify(DETACH_RECEIPT, "info");
						} else if (!isPaired(cfg)) {
							list.updateValue("session", "off");
							c.ui.notify(cfg.hubUrl ? "Pi Remote: not paired yet. Run /rc pair <code> first." : `Pi Remote: ${NEED_HUB}`, "warning");
						} else {
							setChoice(true);
							attach(cfg);
						}
					} else {
						setChoice(false);
						void detach("off");
					}
					tui.requestRender();
				},
				() => done(undefined),
			);
			container.addChild(list);
			return {
				capturesViewportInput: list.capturesViewportInput,
				render: (w: number) => container.render(w),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => {
					list.handleInput(data);
					tui.requestRender();
				},
			};
		});
	}

	async function runRc(a: RcArgs, c: ExtensionCommandContext): Promise<void> {
		switch (a.cmd) {
			case "default": {
				if (runState[REMOTE_DETACH_KEY]) return c.ui.notify(DETACH_RECEIPT, "info");
				const cfg = readConfig();
				if (!isPaired(cfg)) {
					if (!cfg.hubUrl) throw new Error(NEED_HUB);
					const code = await prompts.ownPanel(() => c.ui.input("Pi Remote pairing code (Home Assistant → Pi → Devices → Add device)", "XXXX-XXXX"));
					if (code?.trim()) await pair(c, undefined, code);
					return;
				}
				if (!attached()) {
					if (!canAttach(c)) return c.ui.notify(ONLY_INTERACTIVE, "warning");
					setChoice(true);
					attach(cfg);
					return c.ui.notify(`Pi Remote: attaching this session to ${hubLabel(cfg)}`, "info");
				}
				return c.ui.notify(oneLineStatus(info()), "info");
			}
			case "on": {
				const cfg = readConfig();
				if (!isPaired(cfg)) return c.ui.notify(cfg.hubUrl ? "Pi Remote: not paired yet. Run /rc pair <code> first." : `Pi Remote: ${NEED_HUB}`, "warning");
				if (attached()) return c.ui.notify(oneLineStatus(info()), "info");
				if (!canAttach(c)) return c.ui.notify(ONLY_INTERACTIVE, "warning");
				setChoice(true);
				delete runState[REMOTE_DETACH_KEY];
				attach(cfg);
				return c.ui.notify(`Pi Remote: attaching this session to ${hubLabel(cfg)}`, "info");
			}
			case "off": {
				const was = attached();
				setChoice(false);
				await detach("off");
				return c.ui.notify(was ? "Pi Remote: this session is detached." : "Pi Remote: this session was not attached.", "info");
			}
			case "status":
				return c.ui.notify([formatStatus(info()), platform === "linux" ? staleDaemonWarning(getAgentDir()) : undefined].filter(Boolean).join("\n"), "info");
			case "pair":
				return pair(c, a.url, a.code);
			case "unpair":
				return unpair(c);
			case "auto": {
				const cfg = readConfig();
				if (a.value !== undefined) saveConfig(configFile(), { ...cfg, autoEnable: a.value });
				const v = a.value ?? cfg.autoEnable;
				return c.ui.notify(`Pi Remote: enable on new sessions is ${v ? "on" : "off"}`, "info");
			}
			case "settings":
				return settingsPanel(c);
			case "take": {
				if (!supportsMove(c)) throw new Error("/rc take is only available in an interactive terminal on Linux.");
				checkHandoffAdmission();
				taking = true;
				try {
					await takeSession(a.prefix, {
						check: async () => {
							if (handoffBusy(c) || !handoffIdle(c)) throw new Error("busy");
							if (handoffBlocked(c) || await subagentsRunning()) throw new Error("blocked");
						},
						request: daemonRequest,
						pick: choices => prompts.ownPanel(() => c.ui.select("Take a session from pi-rc", choices)),
						switchSession: file => c.switchSession(file),
					});
				} finally { taking = false; }
				return;
			}
			case "error":
				return c.ui.notify(`Pi Remote: ${a.message}`, "warning");
		}
	}

	// §16.2: only this extension invokes it, with this instance's token; anything else is ignored. Never listed
	// in `get_commands` and refused as a remote prompt (slash.ts).
	pi.registerCommand(TREE_COMMAND, {
		description: "Pi Remote internal (used by the panel; does nothing when typed)",
		handler: async (args, c) => {
			const a = parseTreeArgs(args, treeToken);
			const req = treeOp;
			if (!a || !req || req.seq !== a.seq || req.op !== a.op || req.entryId !== a.entryId || req.state !== "queued") return;
			// Its socket went away (or the session is closing) before pi ran it: dropped without acting.
			if (disposed || req.conn.gen !== req.gen) {
				req.state = "settled";
				clearTimeout(req.timer);
				req.reject(new Error("session is closing"));
				return releaseTree(req);
			}
			req.state = "running";
			try {
				req.resolve(await treeHandler(req, c));
			} catch (err) {
				req.reject(err instanceof Error ? err : new Error(String(err)));
			} finally {
				req.state = "settled";
				clearTimeout(req.timer);
				releaseTree(req);
			}
		},
	});

	pi.registerCommand("rc", {
		description: "Pi Remote: attach or take a hosted session (/rc on|off|status|pair|unpair|auto|settings|take)",
		getArgumentCompletions: (prefix: string) => rcCompletions(prefix),
		handler: async (args, c) => {
			if (disposed) return;
			ctx = c;
			try {
				await runRc(parseRcArgs(args), c);
			} catch (err) {
				c.ui.notify(`Pi Remote: ${errText(err)}`, "error");
			}
		},
	});
}
