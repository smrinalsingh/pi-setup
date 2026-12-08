// Attach rules (DESIGN.md §8.3), session title, footer and `/rc status` text. No pi imports.
import { hubTransportLabel } from "./config.ts";

export type AttachInput = {
	/** process.env.PI_RC */
	env: string | undefined;
	/** A daemon child started through takeover; override only the saved choice. */
	takeover?: boolean;
	/** process.env.PI_SUBAGENT_CHILD === "1": a pi-subagents child (RPC mode, may inherit the parent's rc entry). */
	subagentChild: boolean;
	paired: boolean;
	mode: string;
	/** `enabled` of the latest `rc` custom entry on the branch, if any. */
	sessionChoice: boolean | undefined;
	flag: boolean;
	autoEnable: boolean;
};

/** First match wins. */
export function decideAttach(a: AttachInput): boolean {
	if (a.env === "0") return false;
	if (a.subagentChild) return false;
	if (!a.paired) return false;
	if (a.mode !== "tui" && a.mode !== "rpc") return false;
	if (a.takeover && a.mode === "rpc") return true;
	if (a.sessionChoice !== undefined) return a.sessionChoice;
	if (a.flag || a.env === "1") return true;
	if (a.autoEnable && a.mode === "tui") return true;
	return false;
}

/** `enabled` of the latest `rc` custom entry (written by `/rc on|off`), or undefined when there is none. */
export function latestRcChoice(entries: any[]): boolean | undefined {
	let choice: boolean | undefined;
	for (const e of entries ?? []) if (e?.type === "custom" && e.customType === "rc" && typeof e.data?.enabled === "boolean") choice = e.data.enabled;
	return choice;
}

export const TITLE_MAX = 200;

/**
 * A string that came from the hub (hub name, close reason, error text, a session name set remotely) made safe
 * for the terminal: control and format characters (Unicode Cc, Cf, so escape sequences and bidi overrides) are
 * removed and the result is cut to `max` characters. Non-strings become "".
 */
export function cleanHubText(value: unknown, max = 300): string {
	if (typeof value !== "string") return "";
	return value.replace(/[\p{Cc}\p{Cf}]+/gu, "").slice(0, max);
}

const shown = (v: string | undefined, max = 300) => (v === undefined ? undefined : cleanHubText(v, max) || undefined);

export function sessionTitle(name: string | null | undefined, firstUser: string | undefined): string {
	if (name) return name.slice(0, TITLE_MAX);
	const first = (firstUser ?? "").trim().replace(/\s+/g, " ");
	return first ? first.slice(0, TITLE_MAX) : "New session";
}

export type ConnState = "detached" | "connecting" | "retrying" | "connected" | "unauthorized" | "revoked" | "replaced" | "unsupported";

export function footerText(state: ConnState, viewers: number): string | undefined {
	switch (state) {
		case "connected":
			return viewers > 0 ? `rc ● ${viewers}` : "rc ●";
		case "connecting":
		case "retrying":
			return "rc ○";
		case "unauthorized":
		case "revoked":
		case "unsupported":
			return "rc ✗";
		default:
			return undefined;
	}
}

const STATE_TEXT: Record<ConnState, string> = {
	detached: "detached",
	connecting: "connecting",
	retrying: "reconnecting",
	connected: "connected",
	unauthorized: "unauthorized: pair again with /rc pair",
	revoked: "device revoked: pair again with /rc pair",
	replaced: "replaced by a newer connection for this session",
	unsupported: "hub does not support this protocol version",
};

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	if (h) return `${h}h ${m}m`;
	if (m) return `${m}m ${s % 60}s`;
	return `${s}s`;
}

export type StatusInfo = {
	paired: boolean;
	state: ConnState;
	hubName?: string;
	hubUrl?: string;
	hubPin?: string;
	deviceName?: string;
	deviceId?: string;
	title: string;
	sessionId: string;
	viewers: number;
	autoEnable: boolean;
	lastError?: string;
	connectedAt?: number;
	now: number;
	/** One line about this session's subagents ("Agents: 2 running, 1 needs attention"), when there are any. */
	agents?: string;
};

/** Hub-supplied fields of the status, cleaned for the terminal. */
function cleanStatus(s: StatusInfo): StatusInfo {
	return {
		...s,
		hubName: shown(s.hubName, 100),
		hubUrl: shown(s.hubUrl, 300),
		deviceName: shown(s.deviceName, 100),
		deviceId: shown(s.deviceId, 64),
		title: cleanHubText(s.title, TITLE_MAX),
		sessionId: cleanHubText(s.sessionId, 128),
		lastError: shown(s.lastError, 500),
		agents: shown(s.agents, 200),
	};
}

/** Multi-line `/rc status`. Never includes the token. */
export function formatStatus(status: StatusInfo): string {
	const s = cleanStatus(status);
	const lines = [`Remote control: ${s.paired ? STATE_TEXT[s.state] : "not paired (pair with /rc pair <code>)"}`];
	if (s.paired) {
		lines.push(`Hub: ${s.hubName ?? "?"} (${s.hubUrl ?? "?"})`);
		if (status.hubUrl) lines.push(`Hub transport: ${hubTransportLabel(status.hubUrl, status.hubPin)}`);
		lines.push(`Device: ${s.deviceName ?? "?"} (${s.deviceId ?? "?"})`);
	}
	lines.push(`Session: ${s.title} (${s.sessionId})`);
	lines.push(`Viewers: ${s.state === "connected" ? s.viewers : 0}`);
	if (s.agents) lines.push(s.agents);
	lines.push(`Auto-enable on new sessions: ${s.autoEnable ? "on" : "off"}`);
	lines.push(`Last error: ${s.lastError ?? "none"}`);
	lines.push(`Connected for: ${s.state === "connected" && s.connectedAt ? formatDuration(s.now - s.connectedAt) : "-"}`);
	return lines.join("\n");
}

export function oneLineStatus(status: StatusInfo): string {
	const s = cleanStatus(status);
	if (s.state === "connected") return `rc: connected to ${s.hubName ?? "hub"}, ${s.viewers} viewer${s.viewers === 1 ? "" : "s"}`;
	return `rc: ${STATE_TEXT[s.state]}${s.lastError ? ` (last error: ${s.lastError})` : ""}`;
}
