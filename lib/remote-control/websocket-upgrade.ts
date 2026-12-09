import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export function websocketUpgrade() {
	const key = randomBytes(16).toString("base64");
	const expected = createHash("sha1").update(key + GUID).digest("base64");
	return {
		options: {
			maxHeaderSize: 16384,
			headers: {
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Version": "13",
				"Sec-WebSocket-Key": key,
			},
		},
		accepts({ statusCode, headers }: IncomingMessage): boolean {
			return statusCode === 101 && headers.upgrade?.toLowerCase() === "websocket" &&
				!!headers.connection?.toLowerCase().split(/\s*,\s*/).includes("upgrade") && headers["sec-websocket-accept"] === expected &&
				!Object.hasOwn(headers, "sec-websocket-extensions") && !Object.hasOwn(headers, "sec-websocket-protocol");
		},
	};
}
