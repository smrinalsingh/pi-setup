// `POST /pair` and `POST /unpair` against the hub (DESIGN.md §3.2, §6.1). Uses Node's global fetch; no pi imports.
import { cleanHubText } from "./status.ts";

/**
 * POSTs JSON. `redirect: "error"` so a redirecting hub can never make the body (a pairing code or a device token)
 * go to another host. Node's fetch sends no `Origin` header, which the hub requires of agents.
 */
export async function postJson(url: string, body: object, timeoutMs: number): Promise<{ status: number; ok: boolean; body: any }> {
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		redirect: "error",
		signal: AbortSignal.timeout(timeoutMs),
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
export async function requestPairing(base: string, req: PairRequest, timeoutMs = 10_000): Promise<PairResult> {
	let res: { status: number; ok: boolean; body: any };
	try {
		res = await postJson(`${base}/pair`, req, timeoutMs);
	} catch (err) {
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

/** Best-effort revocation; true when the hub confirmed it. */
export async function requestUnpair(base: string, creds: { deviceId: string; token: string }, timeoutMs = 5_000): Promise<boolean> {
	try {
		return (await postJson(`${base}/unpair`, creds, timeoutMs)).ok;
	} catch {
		return false;
	}
}
