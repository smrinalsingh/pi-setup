import assert from "node:assert/strict";
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	emptyConfig,
	isPaired,
	loadConfig,
	normalizeHubUrl,
	normalizePairingCode,
	parseConfig,
	parseHubPin,
	type RcConfig,
	saveConfig,
	serializeConfig,
	withoutCredentials,
} from "../../lib/remote-control/config.ts";

const full: RcConfig = {
	version: 1,
	hubUrl: "http://192.0.2.10:8377",
	hubName: "Home",
	deviceId: "d_ab12cd34ef56",
	deviceName: "test-machine",
	token: "tok",
	pairedAt: 1764300000000,
	autoEnable: true,
};

test("config round-trips through save/load with mode 0600 and no temp files left", () => {
	const dir = mkdtempSync(join(tmpdir(), "rc-cfg-"));
	const file = join(dir, "nested", "remote-control.json");
	saveConfig(file, full);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(loadConfig(file), { config: full });
	assert.deepEqual(readdirSync(join(dir, "nested")), ["remote-control.json"]);
	const raw = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual(Object.keys(raw), ["version", "hubUrl", "hubName", "deviceId", "deviceName", "token", "pairedAt", "autoEnable"]);
	// Overwriting keeps 0600 even if the old file was looser.
	writeFileSync(file, "{}", { mode: 0o644 });
	saveConfig(file, { ...full, autoEnable: false });
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(loadConfig(file).config.autoEnable, false);
});

test("saveConfig removes the credential temp after a rename failure and preserves the old pairing", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "rc-cfg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "remote-control.json");
	saveConfig(file, full);
	const before = readFileSync(file, "utf8");
	const failure = Object.assign(new Error("sharing violation"), { code: "EPERM" });
	const rename = t.mock.method(fs, "renameSync", (src, dest) => {
		assert.equal(dest, file);
		assert.equal(parseConfig(readFileSync(src, "utf8")).token, "new-fixture-token");
		throw failure;
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => saveConfig(file, { ...full, token: "new-fixture-token" }), (err) => err === failure);
	} finally {
		rename.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(readdirSync(dir), ["remote-control.json"]);
	assert.equal(readFileSync(file, "utf8"), before);
});

test("loadConfig: missing file is an empty config, bad JSON reports an error without content", () => {
	const dir = mkdtempSync(join(tmpdir(), "rc-cfg-"));
	assert.deepEqual(loadConfig(join(dir, "nope.json")), { config: emptyConfig() });
	const bad = join(dir, "bad.json");
	writeFileSync(bad, '{"token":"secret-xyz"');
	const r = loadConfig(bad);
	assert.deepEqual(r.config, emptyConfig());
	assert.match(r.error!, /not valid JSON/);
	assert.ok(!r.error!.includes("secret-xyz"));
});

test("parseConfig drops mistyped fields; isPaired needs hubUrl, deviceId and token", () => {
	const c = parseConfig(JSON.stringify({ version: 1, hubUrl: 5, deviceId: "d_1", token: "", autoEnable: "yes", extra: 1 }));
	assert.deepEqual(c, { version: 1, deviceId: "d_1", autoEnable: false });
	assert.equal(isPaired(c), false);
	assert.equal(isPaired(full), true);
	assert.equal(isPaired(undefined), false);
	assert.deepEqual(parseConfig("null"), emptyConfig());
});

test("withoutCredentials keeps hubUrl and autoEnable only", () => {
	assert.deepEqual(withoutCredentials(full), { version: 1, hubUrl: full.hubUrl, autoEnable: true });
	assert.deepEqual(withoutCredentials(emptyConfig()), emptyConfig());
});

test("normalizeHubUrl derives the agent WebSocket URL", () => {
	assert.deepEqual(normalizeHubUrl("http://192.0.2.10:8377"), { base: "http://192.0.2.10:8377", ws: "ws://192.0.2.10:8377/agent" });
	assert.deepEqual(normalizeHubUrl("http://192.0.2.10:8377/"), { base: "http://192.0.2.10:8377", ws: "ws://192.0.2.10:8377/agent" });
	assert.deepEqual(normalizeHubUrl("10.0.0.5:8377"), { base: "http://10.0.0.5:8377", ws: "ws://10.0.0.5:8377/agent" });
	assert.deepEqual(normalizeHubUrl("hub"), { base: "http://hub", ws: "ws://hub/agent" });
	assert.deepEqual(normalizeHubUrl("hub:8377"), { base: "http://hub:8377", ws: "ws://hub:8377/agent" });
	assert.deepEqual(normalizeHubUrl("hub.example:8377"), { base: "http://hub.example:8377", ws: "ws://hub.example:8377/agent" });
	assert.deepEqual(normalizeHubUrl("http://h/pi/"), { base: "http://h/pi", ws: "ws://h/pi/agent" });
	assert.throws(() => normalizeHubUrl("ftp://h"), /http/);
	assert.throws(() => normalizeHubUrl(""), /empty/);
	assert.throws(() => normalizeHubUrl("http://"), /invalid/);
});

test("normalizeHubUrl rejects malformed and unsupported schemes before assuming LAN HTTP", () => {
	for (const malformed of ["wss:/host", "wss:host", " WSS:/host ", "w\tss:/host", "wss:8377", "https:/x", "http:host", "ws:",
		"wss:///host", "wss://\\host", "https://", "foo:/host", "foo:host", "git+ssh://host", "ftp://host"]) {
		assert.throws(() => normalizeHubUrl(malformed), /invalid hub URL: use http:\/\/, https:\/\/, ws:\/\/ or wss:\/\//, malformed);
	}
});

const hubPin = `sha256/${Buffer.alloc(32, 0xff).toString("base64url")}`;

test("normalizeHubUrl extracts a TLS pin verbatim and omits the fragment from request URLs", () => {
	const tls = { base: "https://hub.example:8443/pi", ws: "wss://hub.example:8443/pi/agent", hubPin };
	assert.deepEqual(normalizeHubUrl(`  https://hub.example:8443/pi//?#${hubPin}  `), tls);
	assert.deepEqual(normalizeHubUrl(tls.base, hubPin), tls);
	assert.throws(() => normalizeHubUrl(tls.base), /add the #sha256\/… part from Add device/);
	assert.throws(() => normalizeHubUrl(`${tls.base}#${hubPin}`, hubPin), /invalid hub TLS pin/);
	assert.throws(() => normalizeHubUrl(`http://h/#${hubPin}`), /only allowed with https/);
	assert.throws(() => normalizeHubUrl("http://h/#"), /only allowed with https/);
	assert.throws(() => normalizeHubUrl("http://h/", hubPin), /only allowed with https/);
});

test("normalizeHubUrl requires a canonical pin for ws/wss and keeps the path prefix on the outer upgrade only", () => {
	for (const scheme of ["ws", "wss"]) {
		const base = `${scheme}://hub.example:8443/pi`;
		const tunnel = { base, ws: "wss://hub.example:8443/agent", hubPin, tunnelUrl: `${base}/tunnel` };
		assert.deepEqual(normalizeHubUrl(`${base}//#${hubPin}`), tunnel);
		assert.deepEqual(normalizeHubUrl(base, hubPin), tunnel);
		assert.equal(normalizeHubUrl(`${scheme}://hub.example#${hubPin}`).tunnelUrl, `${scheme}://hub.example/tunnel`);
		assert.throws(() => normalizeHubUrl(base), /requires a pinned hub key; add the #sha256\/… part from Add device/);
		assert.throws(() => normalizeHubUrl(`${base}#`), /invalid hub TLS pin/);
		assert.throws(() => normalizeHubUrl(`${base}#${hubPin}=`), /invalid hub TLS pin/);
		assert.throws(() => normalizeHubUrl(`${base}#${hubPin}`, hubPin), /invalid hub TLS pin/);
		assert.throws(() => normalizeHubUrl(`${scheme}://`), /invalid hub URL/);
	}
});

test("parseHubPin rejects non-canonical encodings, including URL rewriting", () => {
	assert.deepEqual(parseHubPin(hubPin), Buffer.alloc(32, 0xff));
	for (const invalid of ["", hubPin.toUpperCase(), hubPin.slice(0, -1), `${hubPin}A`, `${hubPin}=`,
		hubPin.replace("_", "/"), hubPin.replace("_", "%5F"), hubPin.replace("_", "\t_"), `${hubPin.slice(0, -1)}9`]) {
		assert.equal(parseHubPin(invalid), undefined, JSON.stringify(invalid));
		assert.throws(() => normalizeHubUrl(`https://h/#${invalid}`), /invalid hub TLS pin/);
	}
});

test("config saves hubPin separately from hubUrl and preserves both after unpairing", () => {
	const tls = { ...full, hubUrl: "https://hub.example:8443", hubPin };
	const raw = serializeConfig(tls);
	assert.deepEqual(JSON.parse(raw), tls);
	assert.deepEqual(parseConfig(raw), tls);
	assert.ok(!raw.includes("#"));
	assert.deepEqual(withoutCredentials(tls), { version: 1, hubUrl: tls.hubUrl, hubPin, autoEnable: true });
});

test("normalizePairingCode is case-insensitive and ignores dashes and spaces", () => {
	assert.equal(normalizePairingCode("K7QF-3MXD"), "K7QF-3MXD");
	assert.equal(normalizePairingCode("k7qf3mxd"), "K7QF-3MXD");
	assert.equal(normalizePairingCode(" k7qf 3m-xd "), "K7QF-3MXD");
	assert.equal(normalizePairingCode("K7QF-3MX"), undefined);
	assert.equal(normalizePairingCode("K7QF-3MXO"), undefined, "O is not in the alphabet");
	assert.equal(normalizePairingCode("K7QF-3MX1"), undefined, "1 is not in the alphabet");
});

test("normalizePairingCode groups a 26-character ticket using the code alphabet", () => {
	const ticket = "K7QF3-MXDR2-C5T6V-YWZ8A-BFGHJK";
	assert.equal(normalizePairingCode(ticket), ticket);
	assert.equal(normalizePairingCode(" k7qf3mxd-r2c5t6v ywz8a b fghjk "), ticket);
	assert.equal(normalizePairingCode(ticket.slice(0, -1)), undefined);
	assert.equal(normalizePairingCode(`${ticket}K`), undefined);
	assert.equal(normalizePairingCode(ticket.replace("K", "O")), undefined, "O is not in the ticket alphabet either");
});

test("package setup config ships no default hub URL", () => {
	const repoSetup = new URL("../../config/setup.json", import.meta.url);
	assert.equal(JSON.parse(readFileSync(repoSetup, "utf8")).remoteControl?.defaultHubUrl, undefined);
});
