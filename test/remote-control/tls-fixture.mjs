import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const openssl = spawnSync("openssl", ["version"]);
export const tlsSkip = openssl.error?.code === "ENOENT" ? "OpenSSL is required to generate a test certificate" : false;

export function tlsFixture(t, maxVersion = "TLSv1.3") {
	const dir = mkdtempSync(join(tmpdir(), "rc-tls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const keyFile = join(dir, "key.pem"), certFile = join(dir, "cert.pem");
	const result = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
		"-subj", "/CN=Pi Remote test hub", "-addext", "subjectAltName=DNS:localhost", "-days", "1", "-keyout", keyFile, "-out", certFile], { encoding: "utf8" });
	assert.equal(result.status, 0, result.error?.message ?? result.stderr);
	const key = readFileSync(keyFile), cert = readFileSync(certFile);
	const digest = createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest();
	const pin = `sha256/${digest.toString("base64url")}`;
	digest[0] ^= 1;
	const wrongPin = `sha256/${digest.toString("base64url")}`;
	const connections = [];
	return {
		pin, wrongPin, connections,
		mismatch: `the hub's TLS key does not match the pinned key (expected ${wrongPin}, got ${pin}). If you reset the hub's key, pair again.`,
		serverFor(handler) {
			const server = createServer({ key, cert, minVersion: "TLSv1.2", maxVersion }, handler);
			// Attach after HTTPS installs its parser: adding a data listener then makes the socket emit
			// decrypted bytes, even when the data is too short to parse as a request.
			server.on("secureConnection", socket => {
				const observation = { bytes: 0, closed: false, version: socket.getProtocol() };
				connections.push(observation);
				socket.prependListener("data", data => { observation.bytes += data.length; });
				socket.once("close", () => { observation.closed = true; });
			});
			return server;
		},
		async closedConnection(index) {
			const deadline = Date.now() + 5000;
			while (!connections[index]?.closed && Date.now() < deadline) await sleep(10);
			assert.ok(connections[index]?.closed, `TLS peer ${index} completed the handshake and then closed`);
			return connections[index];
		},
	};
}
