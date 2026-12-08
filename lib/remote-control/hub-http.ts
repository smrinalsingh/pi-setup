// `POST /pair` and `POST /unpair` against the hub (DESIGN.md §6.1, §24.2). No Origin header or redirects.
import type { IncomingMessage } from "node:http";
import type { HubUrl } from "./config.ts";
import { HubPinMismatchError, pinnedHubRequest } from "./hub-tls.ts";
import { cleanHubText } from "./status.ts";

type JsonResult = { status: number; ok: boolean; body: any };

async function postPinnedJson(url: URL, body: string, signal: AbortSignal, hubPin?: string): Promise<JsonResult> {
	const res = await new Promise<IncomingMessage>((resolve, reject) => {
		const req = pinnedHubRequest(url, hubPin, {
			method: "POST",
			headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
			signal,
		});
		req.once("response", resolve);
		req.once("error", reject);
		req.end(body);
	});
	const status = res.statusCode!;
	if (status >= 300 && status < 400 && res.headers.location) {
		res.destroy();
		throw new Error("hub redirected the request");
	}
	let json: any;
	try {
		const chunks: Buffer[] = [];
		for await (const chunk of res) chunks.push(chunk);
		json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch { /* Like fetch, treat an unreadable JSON body as empty. */ }
	return { status, ok: status >= 200 && status < 300, body: json && typeof json === "object" ? json : {} };
}

export async function postJson(url: string, body: object, timeoutMs: number, hubPin?: string): Promise<JsonResult> {
	const target = new URL(url);
	const signal = AbortSignal.timeout(timeoutMs);
	if (target.protocol === "https:") return postPinnedJson(target, JSON.stringify(body), signal, hubPin);
	if (target.protocol !== "http:" || hubPin !== undefined) throw new Error("only an unpinned http:// or pinned https:// hub is supported");
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		redirect: "error",
		signal,
	});
	const json = await res.json().catch(() => ({}));
	return { status: res.status, ok: res.ok, body: json && typeof json === "object" ? json : {} };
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
export async function requestPairing({ base, hubPin }: HubUrl, req: PairRequest, timeoutMs = 10_000): Promise<PairResult> {
	let res: JsonResult;
	try {
		res = await postJson(`${base}/pair`, req, timeoutMs, hubPin);
	} catch (err) {
		if (err instanceof HubPinMismatchError) throw err;
		throw new Error(`cannot reach the hub at ${base}: ${cleanHubText(errText(err))}`);
	}
	const body = res.body;
	if (res.status === 403) throw new Error("pairing code is invalid or expired. Create a new one in Home Assistant → Pi → Devices → Add device");
	if (res.status === 429) {
		const retry = typeof body.retryAfter === "number" && Number.isFinite(body.retryAfter) ? Math.ceil(body.retryAfter) : "a few";
		throw new Error(`too many failed pairing attempts; retry in ${retry} s`);
	}
	if (!res.ok || typeof body.deviceId !== "string" || typeof body.token !== "string") {
		const detail = cleanHubText(body.error, 100);
		throw new Error(`pairing failed (HTTP ${res.status}${detail ? ` ${detail}` : ""})`);
	}
	const hubName = cleanHubText(body.hubName, 100);
	return { deviceId: body.deviceId, token: body.token, ...(hubName ? { hubName } : {}) };
}

/** Best-effort revocation; true when the hub confirmed it. Report a pin mismatch to the terminal. */
export async function requestUnpair({ base, hubPin }: HubUrl, creds: { deviceId: string; token: string }, timeoutMs = 5_000): Promise<boolean> {
	try {
		return (await postJson(`${base}/unpair`, creds, timeoutMs, hubPin)).ok;
	} catch (err) {
		if (err instanceof HubPinMismatchError) throw err;
		return false;
	}
}
