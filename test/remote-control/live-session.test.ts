import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LiveSession } from "../../lib/remote-control/live-session.ts";
import { livePath, markerPath, probeSocket, requestLiveMove } from "../../lib/remote-control/takeover-local.mjs";
import { SessionMove } from "../../lib/remote-control/takeover.ts";

function fixture(t: TestContext, long = false) {
	const dir = mkdtempSync(join(tmpdir(), "live-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const runtime = long ? join(dir, "long-".repeat(26)) : dir;
	if (long) mkdirSync(runtime);
	const env = { XDG_RUNTIME_DIR: runtime };
	const info = { file: join(dir, "a.jsonl"), cwd: dir, sessionId: "session-a", mode: "tui", name: "Named" };
	const path = livePath(info.sessionId, env), marker = markerPath(dir, info.sessionId);
	return { dir, env, info, path, marker, session: () => info };
}

const failed = () => assert.fail("could not mark session");
const conflict = () => assert.fail("unexpected collision");

test("LiveSession waits for the first saved file, uses a private socket and marker, then cleans both", async t => {
	const f = fixture(t, true);
	const live = new LiveSession({ ...f, failed, conflict });
	try {
		await live.start();
		assert.equal(live.marked, false);
		assert.equal(existsSync(f.marker), false);
		writeFileSync(f.info.file, "{}\n");
		for (let i = 0; i < 30 && !live.marked; i++) await sleep(20);
		assert.equal(live.marked, true);
		const { sessionId, mode, file } = f.info;
		assert.deepEqual(await probeSocket(f.path), { open: true, value: { v: 1, sessionId, mode, file, pid: process.pid } });
		const row = JSON.parse(readFileSync(f.marker, "utf8"));
		assert.deepEqual(row, { v: 1, ...f.info, pid: process.pid, bootId: row.bootId, startedAt: row.startedAt });
		assert.ok(row.startedAt > 0);
		assert.equal(statSync(f.marker).mode & 0o777, 0o600);
		assert.equal(statSync(join(f.env.XDG_RUNTIME_DIR, "pi-rc", "live")).mode & 0o777, 0o700);
	} finally { await live.close(); }
	assert.equal(existsSync(f.path), false);
	assert.equal(existsSync(f.marker), false);
});

test("LiveSession gives a passive client only its identity and rejects an invalid request line", async t => {
	const f = fixture(t);
	writeFileSync(f.info.file, "{}\n");
	const live = new LiveSession({ ...f, failed, conflict, move: () => assert.fail("invalid request entered Move") });
	const exchange = async (request?: object) => {
		const socket = createConnection(f.path).setEncoding("utf8");
		let text = "", sent = false;
		socket.on("data", chunk => {
			text += chunk;
			if (request && !sent && text.includes("\n")) { sent = true; socket.end(JSON.stringify(request) + "\n"); }
		});
		await once(socket, "end");
		return text.trimEnd().split("\n").map(line => JSON.parse(line));
	};
	try {
		await live.start();
		const { sessionId, mode, file } = f.info;
		const identity = { v: 1, sessionId, mode, file, pid: process.pid };
		assert.deepEqual(await exchange(), [identity]);
		assert.deepEqual(await exchange({ v: 1, t: "move", sessionId }), [identity, { ok: false, error: "not_available" }]);
	} finally { await live.close(); }
});

test("LiveSession admits Move without an attachment and returns the shared Move refusals on the socket", async t => {
	const f = fixture(t), { sessionId, file } = f.info;
	writeFileSync(file, "{}\n");
	const requests: object[] = [], events: unknown[] = [];
	let refusal: string | undefined, committed!: () => void;
	const complete = new Promise<void>(resolve => { committed = resolve; });
	const mover = new SessionMove({
		busy: () => refusal === "busy", blocked: () => refusal === "blocked", checkBlocked: async () => false,
		idle: () => true,
		request: async request => {
			if (refusal) throw Error(refusal);
			requests.push(request);
		},
		state: state => events.push(state), commit: committed,
	});
	const live = new LiveSession({ ...f, failed, conflict, move: identity => mover.prepare({ ...identity, pid: process.pid }) });
	try {
		await live.start();
		assert.equal(await requestLiveMove(f.path, () => false), undefined, "not the expected identity");
		const move = () => requestLiveMove(f.path, (identity: { sessionId: string }) => identity.sessionId === sessionId);
		for (refusal of ["busy", "blocked", "not_available", "no_daemon"]) {
			assert.deepEqual(await move(), { ok: false, error: refusal });
			assert.equal(mover.active, false);
		}
		refusal = undefined;
		assert.deepEqual(await move(), { ok: true });
		await complete;
		const adopt = { t: "adopt", sessionId, file, pid: process.pid };
		assert.deepEqual(requests, [{ ...adopt, check: true }, adopt]);
		assert.deepEqual(events, [{ t: "move_state", state: "waiting" }, { t: "move_state", state: "moving" }]);
	} finally { await live.close(); }
});

test("LiveSession collision has one owner and the loser cannot delete the winner's marker", async t => {
	const f = fixture(t);
	writeFileSync(f.info.file, "{}\n");
	const found: unknown[] = [];
	const a = new LiveSession({ ...f, failed, conflict: peer => found.push(peer) });
	const b = new LiveSession({ ...f, failed, conflict: peer => found.push(peer) });
	try {
		await Promise.all([a.start(), b.start()]);
		assert.equal(Number(a.marked) + Number(b.marked), 1);
		assert.equal(found.length, 1);
		assert.equal((found[0] as { pid: number }).pid, process.pid);
		await (a.marked ? b : a).close();
		assert.equal(existsSync(f.marker), true);
		assert.equal((await probeSocket(f.path)).open, true);
	} finally { await (a.marked ? a : b).close(); }
});

for (const signal of ["SIGHUP", "SIGTERM", "SIGKILL"] as const) test(`LiveSession retains the marker for ${signal}, then another process can reclaim the socket`, async t => {
	const f = fixture(t);
	writeFileSync(f.info.file, "{}\n");
	const source = new URL("../../lib/remote-control/live-session.ts", import.meta.url).href;
	const child = spawn(process.execPath, ["--input-type=module", "-e", `
		import { LiveSession } from ${JSON.stringify(source)};
		const [dir, env, info] = JSON.parse(process.argv[1]);
		let live;
		for (const signal of ['SIGHUP', 'SIGTERM']) process.prependListener(signal, async () => {
			await live.close(); process.exit(0);
		});
		live = new LiveSession({ dir, env, session: () => info, failed: () => process.exit(1), conflict: () => process.exit(2) });
		await live.start();
		setInterval(() => {}, 1000);
		console.log('ready');
	`, JSON.stringify([f.dir, f.env, f.info])], { stdio: ["ignore", "pipe", "inherit"] });
	const exit = once(child, "exit");
	try {
		const ready = await Promise.race([once(child.stdout!, "data").then(() => true), exit.then(() => false)]);
		assert.equal(ready, true);
		assert.equal((await probeSocket(f.path)).open, true);
		assert.ok(child.kill(signal));
		await exit;
		assert.equal(existsSync(f.marker), true);
		if (signal === "SIGKILL") assert.equal(existsSync(f.path), true, "crash left a stale socket inode");
		assert.equal((await probeSocket(f.path)).open, false);
		assert.equal(existsSync(f.path), false);
		const live = new LiveSession({ ...f, failed, conflict });
		try { await live.start(); assert.equal(live.marked, true); }
		finally { await live.close(); }
		assert.equal(existsSync(f.marker), false);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await exit;
	}
});
