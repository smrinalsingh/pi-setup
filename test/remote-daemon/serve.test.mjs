import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CONFIG_FILE, saveConfig } from '../../lib/remote-control/config.ts';
import { markerDirectory, markerPath, privateDirectory } from '../../lib/remote-control/takeover-local.mjs';
import { STATUS_FILE } from '../../lib/remote-daemon/status.mjs';
import { saveDaemonConfig } from '../../lib/remote-daemon/storage.mjs';
import { AUTH_LIMIT, FRAME_LIMIT } from '../../lib/remote-daemon/wire.mjs';
import { startFakeTunnel } from '../remote-control/fake-tunnel.mjs';
import { tlsFixture, tlsSkip } from '../remote-control/tls-fixture.mjs';
import { startHub, until } from './fake-hub.mjs';
import { forkingPi, runtimeSandbox } from './runtime-sandbox.mjs';

const waiting = 'Not paired. Waiting; pair this machine with /rc pair in pi.';
function launch(s) {
	const p = spawn(s.launcher, ['serve'], { env: s.env, cwd: s.root, stdio: ['ignore', 'ignore', 'pipe'] });
	const exit = once(p, 'exit');
	let output = '';
	p.stderr.on('data', b => { output += b; });
	return { log: () => output, stop: async () => { if (p.exitCode === null && !p.signalCode) p.kill('SIGTERM'); await exit; } };
}
function closeWith(peer, code) {
	const close = Buffer.from([0x88, 2, 0, 0]);
	close.writeUInt16BE(code, 2);
	peer.s.write(close);
}
const pids = s => readFileSync(join(s.root, 'pids'), 'utf8').trim().split('\n');
const reaped = s => until(() => pids(s).every(pid => !existsSync('/proc/' + pid)), 'all RPC children reaped');

for (const initial of ['missing', 'not private', 'oversized']) test(`serve: ${initial} pairing at startup waits once, then connects without restart`, async t => {
	const s = runtimeSandbox(t);
	const hub = await startHub(); t.after(() => hub.stop());
	if (initial !== 'missing') {
		s.pair(hub.url);
		if (initial === 'not private') chmodSync(join(s.dir, CONFIG_FILE), 0o644);
		else appendFileSync(join(s.dir, CONFIG_FILE), ' '.repeat(64 * 1024)); // valid JSON, too large
	}
	const daemon = launch(s);
	try {
		await until(() => daemon.log().includes(waiting), 'waiting for initial pairing');
		await sleep(1100);
		assert.equal(daemon.log().split(waiting).length - 1, 1);
		assert.equal(hub.peers.length, 0);
		s.pair(hub.url);
		const d = await hub.peer('/daemon');
		assert.ok((await d.cmd({ t: 'sessions', folder: d.auth.folders[0].id })).ok);
	} finally { await daemon.stop(); }
});

test('serve: wrong TLS pin sends no bytes; changing only the saved pin connects the daemon', { skip: tlsSkip }, async t => {
	const s = runtimeSandbox(t);
	const tls = tlsFixture(t, 'TLSv1.2');
	const hub = await startHub(0, 'secret-local-only', tls.serverFor); t.after(() => hub.stop());
	s.pair(hub.url, tls.wrongPin);
	const daemon = launch(s);
	try {
		await until(() => daemon.log().includes(tls.mismatch), 'daemon pin mismatch');
		assert.equal((await tls.closedConnection(0)).bytes, 0, 'no GET /daemon bytes with a wrong pin');
		assert.equal(hub.peers.length, 0);
		s.pair(hub.url, tls.pin);
		const peer = await hub.peer('/daemon');
		assert.equal(peer.auth.role, 'daemon');
		assert.ok((await peer.cmd({ t: 'sessions', folder: peer.auth.folders[0].id })).ok);
		assert.ok(tls.connections.at(-1).bytes > 0, 'the pinned connection carries the upgrade and auth');
	} finally { await daemon.stop(); }
});

test('serve: the daemon reports tunnel refusal, upgrade failure and timeout, then authenticates with a device proof', { skip: tlsSkip }, async t => {
	const s = runtimeSandbox(t);
	const tls = tlsFixture(t);
	const token = 'secret-local-only';
	const hub = await startHub(0, token, tls.serverFor); t.after(() => hub.stop());
	const devices = new Map([['d_local', { token }]]);
	const refused = await startFakeTunnel(t);
	const unavailable = await startFakeTunnel(t, { devices, status: 502 });
	const stalled = await startFakeTunnel(t, { devices, stallUpgrade: true });
	const tunnel = await startFakeTunnel(t, { port: hub.port, devices, path: '/pi/tunnel' });
	s.pair(refused.url, tls.pin);
	const daemon = launch(s);
	try {
		await until(() => daemon.log().includes(`could not reach the hub tunnel: HTTP 403 on WebSocket upgrade; the hub tunnel refused the connection (credential refused, too many attempts, or proxy policy) (${refused.url}/tunnel)`), 'daemon tunnel refusal');
		s.pair(unavailable.url, tls.pin);
		await until(() => daemon.log().includes(`could not reach the hub tunnel: HTTP 502 on WebSocket upgrade (${unavailable.url}/tunnel)`), 'daemon outer upgrade error');
		s.pair(stalled.url, tls.pin);
		await until(() => stalled.pendingUpgrades.size === 1, 'daemon outer upgrade started');
		await until(() => daemon.log().includes(`could not reach the hub tunnel: WebSocket upgrade timed out (${stalled.url}/tunnel)`), 'daemon outer upgrade timeout', 15_000);
		assert.deepEqual(tls.connections, []);
		s.pair(`${tunnel.url}/pi`, tls.pin);
		const peer = await hub.peer('/daemon');
		assert.equal(peer.auth.role, 'daemon');
		assert.ok((await peer.cmd({ t: 'sessions', folder: peer.auth.folders[0].id })).ok);
		assert.deepEqual(tunnel.requests.map(r => r.url), ['/pi/tunnel']);
		assert.ok(tls.connections[0].bytes > 0);
		const status = readFileSync(join(s.dir, STATUS_FILE), 'utf8');
		assert.equal(JSON.parse(status).hub, 'connected');
		for (const { headers } of [...refused.requests, ...unavailable.requests, ...stalled.requests, ...tunnel.requests]) {
			const proof = headers['x-pi-tunnel'];
			assert.ok(proof && !daemon.log().includes(proof) && !status.includes(proof), 'daemon does not expose proofs in logs or status');
		}
	} finally { await daemon.stop(); }
	await until(() => tunnel.peers[0].closed, 'daemon tunnel closed');
});

test('serve: takeover advertises the complete capped folder list and interrupted rows within frame limits', async t => {
	const s = runtimeSandbox(t);
	const hub = await startHub(); t.after(() => hub.stop());
	s.pair(hub.url);
	saveDaemonConfig(s.dir, { version: 1, folders: [s.folder], takeover: true });
	const bucket = join(s.dir, 'sessions', 'bucket');
	mkdirSync(bucket, { recursive: true });
	privateDirectory(markerDirectory(s.dir));
	const timestamp = new Date().toISOString();
	const parent = join(s.folder, ...Array(7).fill('界'.repeat(76)));
	for (let i = 0; i < 128; i++) {
		const id = `row-${i}`, cwd = join(parent, '界'.repeat(68) + i), file = join(bucket, `stamp_${id}.jsonl`);
		mkdirSync(cwd, { recursive: true });
		const entries = [{ type: 'session', version: 3, id, timestamp, cwd },
			{ type: 'message', message: { role: 'user', content: '界'.repeat(140) } },
			{ type: 'session_info', name: '界'.repeat(200) }];
		writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
		if (i < 16) writeFileSync(markerPath(s.dir, id), JSON.stringify({ v: 1, sessionId: id, file }), { mode: 0o600 });
	}
	const daemon = launch(s);
	try {
		const d = await hub.peer('/daemon');
		assert.equal(d.auth.folders.length, 1, 'only the configured roots are sent in auth');
		assert.ok(Buffer.byteLength(JSON.stringify(d.auth)) <= AUTH_LIMIT);
		const state = await until(() => d.frames.find(f => f.t === 'state' && f.folders?.length === 128), 'found folder state');
		assert.equal(state.foldersOmitted, 1);
		const interrupted = await until(() => d.frames.find(f => f.t === 'state' && f.interrupted?.length === 16), 'interrupted state');
		assert.equal(interrupted.folders, undefined, 'an oversized combined snapshot is split into replacement keys');
		assert.ok(d.frames.every(f => Buffer.byteLength(JSON.stringify(f)) <= FRAME_LIMIT));
	} finally { await daemon.stop(); }
});

test('serve: changed or removed pairing closes the old connection and drains resumable sessions before the next auth', async t => {
	const s = runtimeSandbox(t), file = join(s.dir, CONFIG_FILE);
	const a = await startHub(), b = await startHub();
	t.after(() => Promise.all([a.stop(), b.stop()]));
	s.pair(a.url);
	const daemon = launch(s);
	try {
		const old = await a.peer('/daemon'), folder = old.auth.folders[0].id;
		const { data: { sessionId } } = await old.cmd({ t: 'start', folder });
		s.pair(b.url);
		old.send({ t:'cmd', reqId:'too-late', cmd:{ t:'start', folder } });
		await until(() => old.closed, 'old pairing disconnected');
		let d = await b.peer('/daemon');
		assert.deepEqual(d.auth.hosted, []);
		assert.equal(pids(s).length, 1);
		await reaped(s);
		assert.ok((await d.cmd({ t:'start', folder, resume:sessionId })).ok);
		rmSync(file);
		await until(() => d.closed, 'removal disconnected');
		await reaped(s);
		await until(() => daemon.log().includes(waiting), 'removal waits');
		s.pair(b.url);
		d = await b.peer('/daemon');
		assert.deepEqual(d.auth.hosted, []);
		assert.equal((await d.cmd({ t:'sessions', folder })).data.sessions[0].sessionId, sessionId);
	} finally { await daemon.stop(); }
});

test('serve: 4401 and 4403 end hosted sessions; later pairings reconnect but previously refused tokens never do', async t => {
	const s = runtimeSandbox(t), file = join(s.dir, CONFIG_FILE);
	const hubs = await Promise.all(['one', 'two', 'three'].map(token => startHub(0, token)));
	t.after(() => Promise.all(hubs.map(h => h.stop())));
	const pair = (hub, token) => saveConfig(file, { version: 1, autoEnable: false, hubUrl: hub.url, deviceId: 'd_local', token });
	pair(hubs[0], 'one');
	const daemon = launch(s);
	try {
		let id;
		for (const [i, code] of [4401, 4403].entries()) {
			const d = await hubs[i].peer('/daemon'), folder = d.auth.folders[0].id;
			assert.deepEqual(d.auth.hosted, []);
			const r = await d.cmd({ t:'start', folder, ...(id ? {resume:id} : {}) });
			assert.ok(r.ok, r.error); id = r.data.sessionId;
			closeWith(d, code);
			await reaped(s);
			await sleep(1200); // unchanged, refused file must not retry
			assert.equal(hubs[i].peers.length, 1);
			pair(hubs[i + 1], 'one'); // also refuse this token after a URL change or a second revocation
			await sleep(1200);
			assert.equal(hubs[i + 1].peers.length, 0);
			pair(hubs[i + 1], ['two', 'three'][i]);
		}
		const final = await hubs[2].peer('/daemon');
		assert.equal((await final.cmd({ t:'sessions', folder:final.auth.folders[0].id })).data.sessions[0].sessionId, id);
	} finally { await daemon.stop(); }
});

test('serve: a duplicate start is refused in flight; only the last 64 ids on this connection are remembered', async t => {
	const s = runtimeSandbox(t);
	const hub = await startHub(); t.after(() => hub.stop());
	s.pair(hub.url);
	const daemon = launch(s);
	try {
		let d = await hub.peer('/daemon');
		const start = { t:'cmd', reqId:'used', cmd:{ t:'start', folder:d.auth.folders[0].id } };
		const replies = () => d.frames.filter(f => f.t === 'reply' && f.reqId === 'used');
		d.send(start); d.send(start);
		await until(() => replies().length === 2, 'both answers');
		assert.equal(replies().filter(r => r.ok).length, 1);
		assert.match(replies().find(r => !r.ok).error, /duplicate/);
		assert.equal(pids(s).length, 1);
		for (let i = 0; i < 64; i++) d.send({ t:'cmd', reqId:'list' + i, cmd:{ t:'sessions', folder:start.cmd.folder } });
		d.send(start);
		await until(() => replies().length === 3, 'id outside last 64');
		assert.ok(replies().at(-1).ok);
		d.s.destroy(); await until(() => d.closed, 'disconnected');
		d = await hub.peer('/daemon'); d.send(start);
		await until(() => replies().length, 'reuse on new connection');
		assert.ok(replies()[0].ok);
	} finally { await daemon.stop(); }
});

test('serve: auth offers refresh; a refresh after a fork replies with the new id and sends state', async t => {
	const s = runtimeSandbox(t, forkingPi([{ fork: 'second' }]));
	const hub = await startHub(); t.after(() => hub.stop());
	s.pair(hub.url);
	const daemon = launch(s);
	try {
		const d = await hub.peer('/daemon'), folder = d.auth.folders[0].id;
		assert.deepEqual(d.auth.caps, ['refresh']);
		assert.deepEqual((await d.cmd({ t: 'start', folder })).data, { sessionId: 'first' });
		const states = d.frames.filter(f => f.t === 'state').length;
		assert.deepEqual(await d.cmd({ t: 'refresh', sessionId: 'first' }).then(r => [r.ok, r.data]), [true, { sessionId: 'second' }]);
		const state = await until(() => d.frames.filter(f => f.t === 'state').slice(states).find(f => f.hosted?.[0]?.sessionId === 'second'), 'state with the new id');
		assert.deepEqual(state.hosted.map(h => [h.sessionId, h.folder]), [['second', folder]]);
		assert.equal((await d.cmd({ t: 'stop', sessionId: 'first' })).ok, false);
		assert.ok((await d.cmd({ t: 'stop', sessionId: 'second' })).ok);
	} finally { await daemon.stop(); }
});

test('serve: after a reconnect the daemon asks its child again, so a refresh lost meanwhile heals (P1-10)', async t => {
	const s = runtimeSandbox(t, forkingPi([{ fork: 'second' }]));
	const hub = await startHub(); t.after(() => hub.stop());
	s.pair(hub.url);
	const daemon = launch(s);
	try {
		const d = await hub.peer('/daemon'), folder = d.auth.folders[0].id;
		assert.deepEqual((await d.cmd({ t: 'start', folder })).data, { sessionId: 'first' });
		closeWith(d, 1012);
		const again = await until(() => hub.peers.find(p => p !== d && p.path === '/daemon' && p.auth && !p.closed), 'reconnected', 15000);
		await until(() => again.frames.find(f => f.t === 'state' && f.hosted?.[0]?.sessionId === 'second'), 'state with the new id, no refresh frame');
		assert.ok((await again.cmd({ t: 'stop', sessionId: 'second' })).ok);
	} finally { await daemon.stop(); }
});
