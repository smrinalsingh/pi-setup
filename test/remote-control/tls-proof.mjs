// Run explicitly: node --test test/remote-control/tls-proof.mjs (real Pi, no model turns).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { CONFIG_FILE, saveConfig } from "../../lib/remote-control/config.ts";
import { rpc } from "../shells/harness.mjs";
import { startFakeHub } from "./fake-hub.mjs";
import { startFakeTunnel } from "./fake-tunnel.mjs";
import { tlsFixture, tlsSkip } from "./tls-fixture.mjs";

const extension = resolve(import.meta.dirname, "../../extensions/remote-control.ts");

function proofSessions(t, hubUrl) {
	const root = mkdtempSync(join(tmpdir(), "rc-tls-proof-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "agent"), runtime = join(root, "run");
	for (const path of [dir, runtime]) mkdirSync(path, { mode: 0o700 });
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { loopback: {
		baseUrl: `${hubUrl}/v1`, api: "openai-completions", apiKey: "fixture", models: [{ id: "local" }],
	} } }));
	const file = join(dir, CONFIG_FILE);
	const config = () => JSON.parse(readFileSync(file, "utf8"));
	return { config, save: cfg => saveConfig(file, cfg), launch() {
		let child, exited, stderr = "";
		const pi = rpc({ launch(args) {
			child = spawn("pi", ["--offline", "--no-extensions", "--no-session", "--model", "loopback/local", "-e", extension, ...args], {
				cwd: root,
				env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, TERM: "xterm-256color", XDG_RUNTIME_DIR: runtime,
					PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", JITI_FS_CACHE: "0",
					NODE_OPTIONS: "--import=data:text/javascript,delete%20process.env.PI_MANAGED_INSTALL_ROOT" },
				stdio: ["pipe", "pipe", "pipe"],
			});
			exited = once(child, "exit");
			child.stderr.on("data", chunk => { stderr += chunk; });
			return child;
		} });
		const note = (text, mark = 0) => pi.wait(() => pi.records.slice(mark).find(r => r.method === "notify" && r.message.includes(text)), text, 7000);
		const stop = async () => {
			child.stdin.end();
			const timeout = setTimeout(() => child.kill("SIGTERM"), 3000);
			try { assert.deepEqual(await exited, [0, null]); } finally { clearTimeout(timeout); }
		};
		return { pi, child, note, stop, stderr: () => stderr };
	} };
}

for (const viaTunnel of [false, true]) test(`Pi /rc pair (${viaTunnel ? "tunneled" : "direct"} TLS) saves the pin, status abbreviates it, and /rc pair CODE reuses it after unpair`, { skip: tlsSkip, timeout: 30_000 }, async t => {
	const tls = tlsFixture(t, "TLSv1.2");
	const shortCode = "K7QF-3MXD";
	const code = viaTunnel ? "K7QF3-MXDR2-C5T6V-YWZ8A-BFGHJK" : shortCode;
	const nextCode = "32P7R-85FWA-VGD9Z-QTNBX-M6HSYE";
	const hub = await startFakeHub({ codes: [code, nextCode], serverFor: tls.serverFor });
	t.after(() => hub.stop());
	const tunnel = viaTunnel ? await startFakeTunnel(t, { port: hub.port, devices: hub.devices, tickets: hub.codes, path: "/public/tunnel" }) : undefined;
	const url = tunnel ? `${tunnel.url}/public` : hub.url;
	const { config, launch } = proofSessions(t, hub.url);
	const { pi, child, note, stop, stderr } = launch();
	try {
		await pi.prompt(`/rc pair ${url} ${code}`);
		await note("add the #sha256/… part from Add device");
		if (tunnel) {
			await pi.prompt(`/rc pair ${url}#${tls.pin} ${shortCode}`);
			await note("From anywhere pairing needs the long code from the From anywhere command");
			const invalidTicket = code.replace("K", "O");
			await pi.prompt(`/rc pair ${url}#${tls.pin} ${invalidTicket}`);
			const invalid = await note("expected an 8-character pairing code or a 26-character From anywhere ticket");
			assert.ok(!invalid.message.includes(invalidTicket));
			assert.deepEqual(tunnel.requests, [], "short and malformed codes never reach the tunnel");
			await pi.prompt(`/rc pair ${url}#${tls.pin} ${code.replace(/K$/, "M")}`);
			await note("could not reach the hub tunnel: HTTP 403 on WebSocket upgrade; the hub tunnel refused the connection");
			assert.deepEqual(tls.connections, [], "a refused proof never reaches TLS");
		}
		await pi.prompt(`/rc pair ${url}#${tls.wrongPin} ${code}`);
		await note(tls.mismatch);
		assert.equal((await tls.closedConnection(0)).bytes, 0);
		await pi.prompt(`/rc pair ${url}#${tls.pin} ${code.toLowerCase().replaceAll("-", " ")}`);
		await hub.waitFor(f => f.t === "snapshot");
		assert.equal(config().hubUrl, url);
		assert.equal(config().hubPin, tls.pin);
		await pi.prompt("/rc status");
		const via = tunnel ? ` via tunnel ${new URL(tunnel.url).host}` : "";
		const status = await note(`Hub transport: TLS${via}, pinned ${tls.pin.slice(0, 15)}…`);
		assert.ok(!status.message.includes(tls.pin));

		const unpair = pi.prompt("/rc unpair");
		const confirm = await pi.wait(() => pi.records.find(r => r.method === "confirm"), "unpair confirmation", 7000);
		child.stdin.write(JSON.stringify({ type: "extension_ui_response", id: confirm.id, confirmed: true }) + "\n");
		await unpair;
		await note("device unpaired and local credentials deleted");
		assert.equal(config().token, undefined);
		assert.equal(config().hubPin, tls.pin);
		hub.mark();
		await pi.prompt(`/rc pair ${nextCode}`);
		await hub.waitFor(f => f.t === "snapshot");
		assert.deepEqual(hub.requests.map(r => r.path), ["/pair", "/agent", "/unpair", "/pair", "/agent"]);
		assert.deepEqual(hub.http.filter(r => r.path === "/pair").map(r => r.body.code), [code, nextCode]);
		assert.ok(hub.requests.every(r => r.headers["x-pi-tunnel"] === undefined));
		const output = JSON.stringify(pi.records) + stderr() + JSON.stringify(config());
		for (const ticket of viaTunnel ? [code, nextCode] : [nextCode]) {
			assert.ok(!output.includes(ticket) && !output.includes(ticket.replaceAll("-", "")), "Pi does not expose tickets in RPC status, notifications, stderr, or config");
		}
		if (tunnel) {
			assert.deepEqual(tunnel.requests.map(r => r.url), Array(7).fill("/public/tunnel"));
			for (const { headers } of tunnel.requests) {
				const proof = headers["x-pi-tunnel"];
				assert.ok(proof && !output.includes(proof), "Pi does not expose proofs in RPC status, notifications, stderr, or config");
			}
		}
	} finally { await stop(); }
});

test("two attached Pi sessions migrate when one re-pairs their shared configuration from HTTP to pinned TLS", { skip: tlsSkip, timeout: 30_000 }, async t => {
	const code = "K7QF-3MXD";
	const plain = await startFakeHub({ codes: [code] });
	t.after(() => plain.stop());
	const tls = tlsFixture(t);
	const secure = await startFakeHub({ codes: [code], serverFor: tls.serverFor });
	t.after(() => secure.stop());
	const { config, launch } = proofSessions(t, secure.url);
	const first = launch(), second = launch();
	try {
		await first.pi.prompt(`/rc pair ${plain.url} ${code}`);
		const firstAuth = await plain.waitFor(f => f.t === "auth");
		await second.pi.prompt("/rc on");
		const secondAuth = await plain.waitFor(f => f.t === "auth" && f.session.id !== firstAuth.session.id);
		const oldPeer = plain.received.get(secondAuth).peer;
		await plain.waitFor(f => f.t === "snapshot" && plain.received.get(f).peer === oldPeer);
		await second.pi.prompt("/rc status");
		await second.note("Hub transport: plain HTTP (LAN)");

		await first.pi.prompt(`/rc pair ${secure.url}#${tls.pin} ${code}`);
		const migrated = await secure.waitFor(f => f.t === "auth" && f.session.id === secondAuth.session.id);
		assert.equal(migrated.deviceId, config().deviceId);
		assert.equal(migrated.token, config().token);
		assert.notEqual(migrated.deviceId, secondAuth.deviceId);
		const newPeer = secure.received.get(migrated).peer;
		await secure.waitFor(f => f.t === "snapshot" && secure.received.get(f).peer === newPeer);
		await plain.until(() => plain.events.some(e => e.type === "socket-closed" && e.peer === oldPeer), 5000, "old plain TCP connection closed");
		assert.ok(plain.devices.has(secondAuth.deviceId), "the old hub did not revoke the credentials to force migration");
		assert.ok(plain.requests.every(r => r.headers["x-pi-tunnel"] === undefined));
		const mark = second.pi.mark();
		await second.pi.prompt("/rc status");
		const status = await second.note(`Hub transport: TLS, pinned ${tls.pin.slice(0, 15)}…`, mark);
		assert.match(status.message, /^Remote control: connected/);
		assert.ok(!status.message.includes(tls.pin));
	} finally { await Promise.all([first.stop(), second.stop()]); }
});

test("an attached Pi session migrates from direct pinned HTTPS to a tunnel without sending bye: off", { skip: tlsSkip, timeout: 30_000 }, async t => {
	const tls = tlsFixture(t);
	const code = "K7QF-3MXD";
	const hub = await startFakeHub({ codes: [code], serverFor: tls.serverFor });
	t.after(() => hub.stop());
	const tunnel = await startFakeTunnel(t, { port: hub.port, devices: hub.devices, path: "/public/tunnel" });
	const { config, save, launch } = proofSessions(t, hub.url);
	const { pi, note, stop } = launch();
	try {
		await pi.prompt(`/rc pair ${hub.url}#${tls.pin} ${code}`);
		const original = await hub.waitFor(f => f.t === "auth");
		const oldPeer = hub.received.get(original).peer;
		await hub.waitFor(f => f.t === "snapshot" && hub.received.get(f).peer === oldPeer);
		const pairing = config();
		assert.equal(pairing.hubUrl, hub.url);
		assert.equal(pairing.hubPin, tls.pin);
		assert.deepEqual(tunnel.requests, []);
		hub.mark();
		save({ ...pairing, hubUrl: `${tunnel.url}/public` });

		const migrated = await hub.waitFor(f => f.t === "auth" && f.session.id === original.session.id);
		assert.equal(migrated.deviceId, original.deviceId);
		assert.equal(migrated.token, original.token);
		const newPeer = hub.received.get(migrated).peer;
		assert.notEqual(newPeer, oldPeer);
		await hub.waitFor(f => f.t === "snapshot" && hub.received.get(f).peer === newPeer);
		await hub.until(() => hub.events.some(e => e.type === "socket-closed" && e.peer === oldPeer), 5000, "old direct TLS connection closed");
		assert.ok(!oldPeer.frames.some(f => f.t === "bye" && f.reason === "off"));
		assert.deepEqual(hub.requests.map(r => r.path), ["/pair", "/agent", "/agent"]);
		assert.deepEqual(tunnel.requests.map(r => r.url), ["/public/tunnel"]);
		await pi.prompt("/rc status");
		const status = await note(`Hub transport: TLS via tunnel ${new URL(tunnel.url).host}`);
		assert.match(status.message, /^Remote control: connected/);
	} finally { await stop(); }
});
