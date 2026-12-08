// One verified socket per hub request; neither the global HTTPS agent nor TLS session reuse is involved.
import { createHash, timingSafeEqual } from "node:crypto";
import { request, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { addAbortSignal } from "node:stream";
import { connect } from "node:tls";
import { HUB_PIN_REQUIRED, parseHubPin } from "./config.ts";

export class HubPinMismatchError extends Error {
	constructor(expected: string, got: string) {
		super(`the hub's TLS key does not match the pinned key (expected ${expected}, got ${got}). If you reset the hub's key, pair again.`);
	}
}

export function pinnedHubRequest(url: URL, hubPin: string | undefined, options: Omit<RequestOptions, "agent" | "createConnection">) {
	const pin = parseHubPin(hubPin);
	if (!pin) throw new Error(`https:// requires a valid pinned hub key; ${HUB_PIN_REQUIRED}`);
	const host = url.hostname.replace(/^\[|\]$/g, "");
	return request(url, {
		...options,
		agent: undefined,
		// Do not give the HTTP client a socket until secureConnect and pin verification. With
		// rejectUnauthorized:false, Node's checkServerIdentity alone cannot enforce a pin.
		createConnection(_options, done) {
			const socket = connect({
				host,
				port: Number(url.port || 443),
				servername: isIP(host) ? undefined : host,
				minVersion: "TLSv1.2",
				rejectUnauthorized: false,
				checkServerIdentity: () => undefined,
			});
			const onError = (err: Error) => done(err, socket);
			socket.once("error", onError);
			if (options.signal) addAbortSignal(options.signal, socket);
			socket.once("secureConnect", () => {
				try {
					const leaf = socket.getPeerX509Certificate();
					if (!leaf) throw new Error("the hub did not present a TLS certificate");
					const digest = createHash("sha256").update(leaf.publicKey.export({ type: "spki", format: "der" })).digest();
					if (!timingSafeEqual(pin, digest)) throw new HubPinMismatchError(hubPin!, `sha256/${digest.toString("base64url")}`);
				} catch (err) {
					socket.destroy(err as Error);
					return;
				}
				socket.off("error", onError);
				done(null, socket);
			});
			return undefined;
		},
	});
}
