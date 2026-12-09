// `POST /pair` and `POST /unpair` against the hub (DESIGN.md §6.1, §24.2). No Origin header or redirects.
import type { IncomingMessage } from "node:http";
import { normalizePairingCode, normalizePairingTicket, type HubUrl } from "./config.ts";
import { HubPinMismatchError, pinnedHubRequest } from "./hub-tls.ts";
import { HubTunnelError, type DeviceTunnelCredentials, type HubTunnelTarget } from "./hub-tunnel.ts";
import { cleanHubText } from "./status.ts";

type JsonResult = { status: number; ok: boolean; body: any };
const RESPONSE_LIMIT = 64 * 1024;
class HubResponseTooLarge extends Error {}

async function readJson(chunks: AsyncIterable<Uint8Array> | null, destroy?: () => void): Promise<any> {
	if (!chunks) return {};
	try {
		const parts: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of chunks) {
			size += chunk.byteLength;
			if (size > RESPONSE_LIMIT) {
				destroy?.(); // Fetch cancels its stream when the iterator exits on throw.
				throw new HubResponseTooLarge("hub response exceeds 64 KiB");
			}
			parts.push(chunk);
		}
		const json = JSON.parse(Buffer.concat(parts, size).toString("utf8"));
		if (json && typeof json === "object") return json;
	} catch (err) {
		if (err instanceof HubResponseTooLarge) throw err;
		// Treat an unreadable JSON body as empty.
	}
	return {};
}

async function postPinnedJson(url: URL, body: string, signal: AbortSignal, hubPin: string | undefined, readBody: boolean, tunnel?: HubTunnelTarget): Promise<JsonResult> {
	let tunnelError: HubTunnelError | undefined;
	const res = await new Promise<IncomingMessage>((resolve, reject) => {
		const req = pinnedHubRequest(url, hubPin, {
			method: "POST",
			headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
			signal,
		}, tunnel);
		req.once("response", resolve);
		req.once("error", (err) => {
			if (err instanceof HubTunnelError) tunnelError = err;
			reject(err);
		});
		req.end(body);
	});
	const status = res.statusCode!;
	if (status >= 300 && status < 400 && res.headers.location) {
		res.destroy();
		throw new Error("hub redirected the request");
	}
	if (!readBody) res.destroy();
	const json = readBody ? await readJson(res, () => res.destroy()) : {};
	// After headers, Node reports an interrupted body separately from the transport error on the request.
	if (readBody && !res.complete && tunnelError) throw tunnelError;
	return { status, ok: status >= 200 && status < 300, body: json };
}

export async function postJson(url: string, body: object, timeoutMs: number, hubPin?: string, readBody = true): Promise<JsonResult> {
	const target = new URL(url);
	const signal = AbortSignal.timeout(timeoutMs);
	if (target.protocol === "https:") return postPinnedJson(target, JSON.stringify(body), signal, hubPin, readBody);
	if (target.protocol !== "http:" || hubPin !== undefined) throw new Error("only an unpinned http:// or pinned https:// hub is supported");
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		redirect: "error",
		signal,
	});
	if (!readBody) await res.body?.cancel().catch(() => {});
	return { status: res.status, ok: res.ok, body: readBody ? await readJson(res.body) : {} };
}

function postHubJson({ base, hubPin, tunnelUrl }: HubUrl, path: "/pair" | "/unpair", body: PairRequest | DeviceTunnelCredentials, timeoutMs: number, readBody = true): Promise<JsonResult> {
	if (!tunnelUrl) return postJson(`${base}${path}`, body, timeoutMs, hubPin, readBody);
	const credentials = "code" in body ? { ticket: body.code } : body;
	const url = new URL(path, base);
	url.protocol = "https:";
	return postPinnedJson(url, JSON.stringify(body), AbortSignal.timeout(timeoutMs), hubPin, readBody, { url: tunnelUrl, credentials });
}

export type PairRequest = { code: string; name: string; platform: string; user: string; piVersion: string };
export type PairResult = { deviceId: string; token: string; hubName?: string };

const errText = (err: unknown): string => {
	const e = err as { message?: string; cause?: { code?: string; message?: string } };
	const msg = e?.message ?? String(err);
	const cause = e?.cause?.code ?? e?.cause?.message;
	return cause && !msg.includes(cause) ? `${msg} (${cause})` : msg;
};

/** Pairs this device. Every error message is safe to show in the terminal. */
export async function requestPairing(hub: HubUrl, req: PairRequest, timeoutMs = 10_000): Promise<PairResult> {
	const code = normalizePairingCode(req.code);
	if (!code) throw new Error("expected an 8-character pairing code or a 26-character From anywhere ticket");
	const ticket = normalizePairingTicket(code);
	if (hub.tunnelUrl && !ticket) {
		throw new Error("From anywhere pairing needs the long code from the From anywhere command");
	}
	// Do not persist or display a ticket that the hub accidentally echoes in its response.
	const ticketSymbols = ticket?.replaceAll("-", "");
	const echoesTicket = (value: unknown) => ticketSymbols !== undefined && typeof value === "string"
		&& cleanHubText(value, value.length).toUpperCase().replace(/[\s-]/g, "").includes(ticketSymbols);
	let res: JsonResult;
	try {
		res = await postHubJson(hub, "/pair", { ...req, code }, timeoutMs);
	} catch (err) {
		if (err instanceof HubPinMismatchError || err instanceof HubTunnelError) throw err;
		throw new Error(`cannot reach the hub at ${hub.base}: ${cleanHubText(errText(err))}`);
	}
	const body = res.body;
	if (res.status === 403) throw new Error("pairing code is invalid or expired. Create a new one in Home Assistant → Pi → Devices → Add device");
	if (res.status === 429) {
		const retry = typeof body.retryAfter === "number" && Number.isFinite(body.retryAfter) ? Math.ceil(body.retryAfter) : "a few";
		throw new Error(`too many failed pairing attempts; retry in ${retry} s`);
	}
	if (!res.ok || typeof body.deviceId !== "string" || typeof body.token !== "string" || echoesTicket(body.deviceId) || echoesTicket(body.token)) {
		const detail = echoesTicket(body.error) ? "" : cleanHubText(body.error, 100);
		throw new Error(`pairing failed (HTTP ${res.status}${detail ? ` ${detail}` : ""})`);
	}
	const hubName = echoesTicket(body.hubName) ? "" : cleanHubText(body.hubName, 100);
	return { deviceId: body.deviceId, token: body.token, ...(hubName ? { hubName } : {}) };
}

/** Best-effort revocation; true when the hub confirmed it. Report pin and tunnel failures to the terminal. */
export async function requestUnpair(hub: HubUrl, creds: DeviceTunnelCredentials, timeoutMs = 5_000): Promise<boolean> {
	try {
		return (await postHubJson(hub, "/unpair", creds, timeoutMs, false)).ok;
	} catch (err) {
		if (err instanceof HubPinMismatchError || err instanceof HubTunnelError) throw err;
		return false;
	}
}
