// Run explicitly: node --test test/remote-control/tls-proof.mjs (real Pi, no model turns).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { rpc } from "../shells/harness.mjs";
import { startFakeHub } from "./fake-hub.mjs";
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
	const config = () => JSON.parse(readFileSync(join(dir, "remote-control.json"), "utf8"));
	return { config, launch() {
		let child, exited;
		const pi = rpc({ launch(args) {
			child = spawn("pi", ["--offline", "--no-extensions", "--no-session", "--model", "loopback/local", "-e", extension, ...args], {
				cwd: root,
				env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, TERM: "xterm-256color", XDG_RUNTIME_DIR: runtime,
					PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", JITI_FS_CACHE: "0",
					NODE_OPTIONS: "--import=data:text/javascript,delete%20process.env.PI_MANAGED_INSTALL_ROOT" },
				stdio: ["pipe", "pipe", "pipe"],
			});
			exited = once(child, "exit");
			return child;
		} });
		const note = (text, mark = 0) => pi.wait(() => pi.records.slice(mark).find(r => r.method === "notify" && r.message.includes(text)), text, 7000);
		const stop = async () => {
			child.stdin.end();
			const timeout = setTimeout(() => child.kill("SIGTERM"), 3000);
			try { assert.deepEqual(await exited, [0, null]); } finally { clearTimeout(timeout); }
		};
		return { pi, child, note, stop };
	} };
}

test("Pi /rc pair saves the TLS pin, status abbreviates it, and /rc pair CODE reuses it after unpair", { skip: tlsSkip, timeout: 30_000 }, async t => {
	const tls = tlsFixture(t, "TLSv1.2");
	const code = "K7QF-3MXD", nextCode = "K7QF-3MXE";
	const hub = await startFakeHub({ codes: [code, nextCode], serverFor: tls.serverFor });
	t.after(() => hub.stop());
	const { config, launch } = proofSessions(t, hub.url);
	const { pi, child, note, stop } = launch();
	try {
		await pi.prompt(`/rc pair ${hub.url} ${code}`);
		await note("add the #sha256/… part from Add device");
		await pi.prompt(`/rc pair ${hub.url}#${tls.wrongPin} ${code}`);
		await note(tls.mismatch);
		assert.equal((await tls.closedConnection(0)).bytes, 0);
		await pi.prompt(`/rc pair ${hub.url}#${tls.pin} ${code}`);
		await hub.waitFor(f => f.t === "snapshot");
		assert.equal(config().hubUrl, hub.url);
		assert.equal(config().hubPin, tls.pin);
		await pi.prompt("/rc status");
		const status = await note(`TLS, pinned ${tls.pin.slice(0, 15)}…`);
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
		const mark = second.pi.mark();
		await second.pi.prompt("/rc status");
		const status = await second.note(`Hub transport: TLS, pinned ${tls.pin.slice(0, 15)}…`, mark);
		assert.match(status.message, /^Remote control: connected/);
		assert.ok(!status.message.includes(tls.pin));
	} finally { await Promise.all([first.stop(), second.stop()]); }
});
