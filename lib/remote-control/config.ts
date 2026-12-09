// Pi Remote device config (<agentDir>/remote-control.json), hub URL and pairing-code handling.
// No pi imports: runs under `node --test` directly.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CONFIG_FILE = "remote-control.json";
export const HUB_PIN_REQUIRED = "add the #sha256/… part from Add device";

export type RcConfig = {
	version: 1;
	hubUrl?: string;
	hubPin?: string;
	hubName?: string;
	deviceId?: string;
	deviceName?: string;
	token?: string;
	pairedAt?: number;
	autoEnable: boolean;
};

export type PairedConfig = RcConfig & { hubUrl: string; deviceId: string; token: string };

export const emptyConfig = (): RcConfig => ({ version: 1, autoEnable: false });

export const isPaired = (cfg: RcConfig | undefined): cfg is PairedConfig => !!(cfg?.hubUrl && cfg.deviceId && cfg.token);

type PairingIdentity = Pick<PairedConfig, "hubUrl" | "hubPin" | "deviceId" | "token">;
export function samePairing(a: PairingIdentity | undefined, b: PairingIdentity | undefined): boolean {
	return !!a && !!b && a.hubUrl === b.hubUrl && a.hubPin === b.hubPin && a.deviceId === b.deviceId && a.token === b.token;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** Lenient parse: unknown or mistyped fields are dropped. Throws on invalid JSON. */
export function parseConfig(text: string): RcConfig {
	const raw = JSON.parse(text);
	const cfg = emptyConfig();
	if (!raw || typeof raw !== "object") return cfg;
	for (const k of ["hubUrl", "hubPin", "hubName", "deviceId", "deviceName", "token"] as const) {
		const v = str(raw[k]);
		if (v) cfg[k] = v;
	}
	if (typeof raw.pairedAt === "number") cfg.pairedAt = raw.pairedAt;
	cfg.autoEnable = raw.autoEnable === true;
	return cfg;
}

export function serializeConfig(cfg: RcConfig): string {
	const out: Record<string, unknown> = { version: 1 };
	for (const k of ["hubUrl", "hubPin", "hubName", "deviceId", "deviceName", "token", "pairedAt"] as const) if (cfg[k] !== undefined) out[k] = cfg[k];
	out.autoEnable = cfg.autoEnable;
	return JSON.stringify(out, null, 2) + "\n";
}

/** Missing file → empty config. Unreadable file → empty config plus an error message (never the content). */
export function loadConfig(file: string): { config: RcConfig; error?: string } {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (err) {
		if ((err as { code?: string }).code === "ENOENT") return { config: emptyConfig() };
		return { config: emptyConfig(), error: `cannot read ${file}: ${(err as Error).message}` };
	}
	try {
		return { config: parseConfig(text) };
	} catch {
		return { config: emptyConfig(), error: `${file} is not valid JSON` };
	}
}

/** Atomic write (temp file + rename), mode 0600. */
export function saveConfig(file: string, cfg: RcConfig): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	let renamed = false;
	try {
		writeFileSync(tmp, serializeConfig(cfg), { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, file);
		renamed = true;
	} finally {
		if (!renamed) rmSync(tmp, { force: true });
	}
}

/** Drops credentials but keeps the hub address and its pin for the next `/rc pair <code>`. */
export function withoutCredentials(cfg: RcConfig): RcConfig {
	return { version: 1, ...(cfg.hubUrl ? { hubUrl: cfg.hubUrl } : {}), ...(cfg.hubPin ? { hubPin: cfg.hubPin } : {}), autoEnable: cfg.autoEnable };
}

export type HubUrl = { base: string; ws: string; hubPin?: string; tunnelUrl?: string };

/** Accept only the canonical, unpadded base64url encoding of a 32-byte SHA-256 digest. */
export function parseHubPin(pin: unknown): Buffer | undefined {
	if (typeof pin !== "string" || pin.length !== 50 || !/^sha256\/[A-Za-z0-9_-]{43}$/.test(pin)) return;
	const b64 = pin.slice(7);
	const bytes = Buffer.from(b64, "base64url");
	if (bytes.toString("base64url") === b64) return bytes;
}

/** Pairing supplies the pin in the fragment; saved pairings supply it separately. */
export function normalizeHubUrl(input: string, savedPin?: string): HubUrl {
	let s = String(input ?? "").trim();
	if (!s) throw new Error("hub URL is empty");
	// Classify the scheme even if URL would strip embedded tabs or line breaks.
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s.replace(/[\t\r\n]/g, ""))?.[1];
	const supported = /^(?:https?|wss?)$/i.test(scheme ?? "");
	// A numeric port can belong to a LAN host, but never reinterpret a known scheme as a host.
	const bareHostPort = /^[a-z][a-z0-9.-]*:\d+(?:[/?#]|$)/i.test(s);
	if (supported || (scheme && !bareHostPort)) {
		// URL alone silently repairs missing or extra slashes in special schemes.
		if (!/^(?:https?|wss?):\/\/[^/\\?#\s]+(?:[/?#]|$)/i.test(s)) {
			throw new Error("invalid hub URL: use http://, https://, ws:// or wss:// followed by a host");
		}
	} else {
		s = `http://${s}`;
	}
	let u: URL;
	try {
		u = new URL(s);
	} catch {
		throw new Error(`invalid hub URL: ${input}`);
	}
	const tunnel = u.protocol === "ws:" || u.protocol === "wss:";
	const tls = tunnel || u.protocol === "https:";
	if (!tls && u.protocol !== "http:") throw new Error(`hub URL must be http://, https://, ws:// or wss://: ${input}`);
	const fragment = s.indexOf("#");
	const hubPin = fragment < 0 ? savedPin : s.slice(fragment + 1);
	if (tls) {
		if (hubPin === undefined) throw new Error(`${u.protocol}// requires a pinned hub key; ${HUB_PIN_REQUIRED}`);
		if (!parseHubPin(hubPin) || (fragment >= 0 && savedPin !== undefined)) {
			throw new Error(`invalid hub TLS pin; ${HUB_PIN_REQUIRED}`);
		}
	} else if (hubPin !== undefined) {
		throw new Error("hub URL fragments and TLS pins are only allowed with https://, ws:// or wss://");
	}
	const path = u.pathname.replace(/\/+$/, "");
	const base = `${u.protocol}//${u.host}${path}`;
	// The public path prefix belongs to the outer request, not the hub's TLS listener.
	const ws = `${tls ? "wss:" : "ws:"}//${u.host}${tunnel ? "" : path}/agent`;
	return { base, ws, ...(hubPin ? { hubPin } : {}), ...(tunnel ? { tunnelUrl: `${base}/tunnel` } : {}) };
}

export function hubTransportLabel(hubUrl: string, hubPin?: string): string {
	try {
		const hub = normalizeHubUrl(hubUrl, hubPin);
		if (!hub.hubPin) return "plain HTTP (LAN)";
		const via = hub.tunnelUrl ? ` via tunnel ${new URL(hub.tunnelUrl).host}` : "";
		return `TLS${via}, pinned ${hub.hubPin.slice(0, 15)}…`;
	} catch {
		return "invalid hub pairing (pair again with /rc pair)";
	}
}

const PAIRING_ALPHABET = /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]+$/;

/** Case-insensitive, `-` and spaces ignored. Returns the canonical grouped code or ticket. */
export function normalizePairingCode(input: string): string | undefined {
	const s = String(input ?? "").toUpperCase().replace(/[\s-]/g, "");
	if (!PAIRING_ALPHABET.test(s)) return;
	if (s.length === 8) return `${s.slice(0, 4)}-${s.slice(4)}`;
	if (s.length === 26) return `${s.slice(0, 5)}-${s.slice(5, 10)}-${s.slice(10, 15)}-${s.slice(15, 20)}-${s.slice(20)}`;
}

export function normalizePairingTicket(input: string): string | undefined {
	const code = normalizePairingCode(input);
	return code?.length === 30 ? code : undefined;
}
