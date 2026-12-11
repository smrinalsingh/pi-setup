import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CHECK_EVERY_MS, RECHECK_AFTER_CHANGE_MS, SessionHost } from '../../lib/remote-daemon/host.mjs';
import { folderFor } from '../../lib/remote-daemon/policy.mjs';
import { SESSION_QUERY_MS } from '../../lib/remote-daemon/child.mjs';
import { DAEMON_CONFIG, loadSessions, saveDaemonConfig, saveSessions, SESSION_RECORD } from '../../lib/remote-daemon/storage.mjs';
import { HOSTED_ACTIVITY, HOSTED_HOLDS } from '../../lib/remote-control/hosted-holds.ts';
import { RELEASE_GATE } from '../../lib/remote-control/takeover.ts';
import { forkingPi, runtimeSandbox } from './runtime-sandbox.mjs';
import { until } from './fake-hub.mjs';

function hostIn(s, now = Date.now, idleNow) {
	const log = [], states = [];
	const host = new SessionHost(s.dir, { env: s.env, now, idleNow, log: msg => log.push(msg), changed: () => states.push(host.state()) });
	const command = async (cmd, deadline = now() + 30000) => {
		let result;
		await host.command({ t: 'cmd', reqId: 'test', cmd }, { deadline, checkPairing: () => {}, reply: data => { result = data; } });
		return result;
	};
	const folder = folderFor(s.folder).id;
	return { host, log, states, command, folder };
}

function record(s, id, time) {
	return { sessionId: id, folder: folderFor(s.folder).id, file: join(s.folder, id + '.jsonl'), name: null, startedAt: time, lastUsedAt: time };
}

for (const wrong of ['id', 'file']) test(`resume refuses and stops pi when get_state reports a different ${wrong} after the header check`, async t => {
	const s = runtimeSandbox(t, `state(${wrong === 'id' ? "'foreign'" : "'owned'"}, process.argv[5]${wrong === 'file' ? " + '.other.jsonl'" : ''});`);
	const r = record(s, 'owned', 1);
	writeFileSync(r.file, JSON.stringify({ type: 'session', id: 'owned', cwd: s.folder }) + '\n');
	saveSessions(s.dir, [r]);
	const { host, command, states } = hostIn(s);
	try {
		await assert.rejects(command({ t: 'start', folder: r.folder, resume: 'owned' }), /unexpected session identity/);
		await until(() => !host.children.size, 'unacknowledged pi reaped');
		assert.ok(states.every(s => !s.hosted.length));
	} finally { await host.stop(); }
});

test('sessions leaves missing files out before taking the newest 20', async t => {
	const s = runtimeSandbox(t);
	const records = Array.from({ length: 42 }, (_, i) => record(s, 's' + i, i));
	for (const r of records.slice(0, 21)) writeFileSync(r.file, JSON.stringify({ type: 'session', id: r.sessionId, cwd: s.folder }) + '\n');
	mkdirSync(records[30].file);
	symlinkSync(records[0].file, records[31].file);
	saveSessions(s.dir, records);
	const { command, folder } = hostIn(s);
	assert.deepEqual((await command({ t: 'sessions', folder })).sessions.map(r => r.sessionId), records.slice(1, 21).reverse().map(r => r.sessionId));
	await assert.rejects(command({ t: 'start', folder, resume: 's41' }), /no longer exists/);
});

test('HostedChild skips an oversized event and processes the next RPC line without ending the session', async t => {
	const s = runtimeSandbox(t, `process.stdout.write('x'.repeat(8 * 1024 * 1024 + 1) + '\\n'); state('after', join(process.cwd(), 'after.jsonl'));`);
	const { command, folder, host } = hostIn(s);
	try {
		assert.deepEqual(await command({ t: 'start', folder }), { sessionId: 'after' });
		assert.equal(host.state().hosted[0].sessionId, 'after');
	} finally { await host.stop(); }
});

test('a startup dialog is cancelled, and the deadline reports why pi never became ready', async t => {
	const s = runtimeSandbox(t, `
		console.log(JSON.stringify({ type: 'extension_ui_request', method: 'confirm', id: 'startup' }));
		process.stdin.on('data', b => writeFileSync(join(process.env.HOME, 'input'), b, {flag:'a'}));
	`);
	let wall = 100;
	const { command, folder, host } = hostIn(s, () => wall);
	try {
		const start = command({ t: 'start', folder });
		const input = join(s.root, 'input');
		await until(() => existsSync(input) && readFileSync(input, 'utf8').includes('extension_ui_response'), 'RPC cancellation');
		assert.deepEqual(JSON.parse(readFileSync(input, 'utf8').trim().split('\n').at(-1)), { type: 'extension_ui_response', id: 'startup', cancelled: true });
		wall += 30000; // as if suspended before pi ever responded; no monotonic timer has fired
		host.sweep();
		await assert.rejects(start, { message: 'an extension asked a question while starting' });
		await until(() => !host.children.size, 'stalled pi reaped');
	} finally { await host.stop(); }
});

test('a ready pi that crosses its wall deadline during record persistence is reaped, never announced', async t => {
	const s = runtimeSandbox(t);
	let wall = 100;
	const { command, folder, host, log, states } = hostIn(s, () => wall);
	const save = host.save.bind(host);
	t.mock.method(host, 'save', c => { save(c); wall += 30001; });
	try {
		await assert.rejects(command({ t: 'start', folder }), /30 seconds/);
		await until(() => !host.children.size, 'late pi reaped');
		assert.ok(states.every(s => !s.hosted.length));
		assert.ok(!log.includes('session started'));
	} finally { await host.stop(); }
});

test('a session that needs SIGKILL logs one fixed line on exit', async t => {
	const s = runtimeSandbox(t, `process.on('SIGTERM', () => {}); setInterval(() => {}, 60000); state('held', join(process.cwd(), 'held.jsonl'));`);
	const { command, folder, host, log } = hostIn(s);
	try {
		await command({ t: 'start', folder });
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const stopped = command({ t: 'stop', sessionId: 'held' });
		t.mock.timers.tick(15000);
		await stopped;
		assert.deepEqual(log, ['session started', 'session stopped with SIGKILL']);
	} finally { t.mock.timers.reset(); await host.stop(); }
});

const asked = s => existsSync(join(s.root, 'asked')) ? readFileSync(join(s.root, 'asked'), 'utf8').trim().split('\n') : [];

test('refresh follows a forked child to its new id: hosted entry, record, stop, and a later resume use the new id; the old one stays resumable', async t => {
	const s = runtimeSandbox(t, forkingPi([{ fork: 'second' }]));
	const { host, command, folder, states, log } = hostIn(s);
	try {
		assert.deepEqual(await command({ t: 'start', folder }), { sessionId: 'first' });
		const [{ startedAt }] = host.state().hosted;
		const recordedStart = loadSessions(s.dir)[0].startedAt;
		assert.deepEqual(await command({ t: 'refresh', sessionId: 'first' }), { sessionId: 'second' });
		assert.deepEqual(host.state().hosted, [{ sessionId: 'second', folder, startedAt }]);
		assert.deepEqual(states.at(-1).hosted, [{ sessionId: 'second', folder, startedAt }]);
		const records = loadSessions(s.dir);
		assert.deepEqual(records.map(r => r.sessionId).sort(), ['first', 'second'], 'the old record is kept');
		const r = records.find(r => r.sessionId === 'second');
		assert.equal(records.find(r => r.sessionId === 'first').file, join(s.folder, 'first.jsonl'));
		assert.equal(r.file, join(s.folder, 'second.jsonl'));
		assert.equal(r.folder, folder);
		assert.equal(r.startedAt, recordedStart);
		assert.ok(log.includes('hosted session changed id'));
		await assert.rejects(command({ t: 'stop', sessionId: 'first' }), /not hosted/);
		await assert.rejects(command({ t: 'refresh', sessionId: 'first' }), /not hosted/);
		assert.deepEqual(await command({ t: 'stop', sessionId: 'second' }), {});
		await until(() => !host.children.size, 'forked pi stopped');
		assert.deepEqual(loadSessions(s.dir).map(r => [r.sessionId, r.file]).sort(), [['first', join(s.folder, 'first.jsonl')], ['second', join(s.folder, 'second.jsonl')]]);
	} finally { await host.stop(); }
	const restarted = hostIn(s);
	try {
		assert.deepEqual((await restarted.command({ t: 'sessions', folder })).sessions.map(r => r.sessionId).sort(), ['first', 'second']);
		assert.deepEqual(await restarted.command({ t: 'start', folder, resume: 'second' }), { sessionId: 'second' });
		assert.deepEqual(await restarted.command({ t: 'start', folder, resume: 'first' }), { sessionId: 'first' }, 'the pre-fork session resumes');
	} finally { await restarted.host.stop(); }
});

test('refresh with an unchanged id replies with it and changes nothing', async t => {
	const s = runtimeSandbox(t, forkingPi([{ same: true }]));
	const { host, command, folder, states } = hostIn(s);
	try {
		await command({ t: 'start', folder });
		const before = { hosted: host.state().hosted, states: states.length, record: readFileSync(join(s.dir, SESSION_RECORD), 'utf8') };
		assert.deepEqual(await command({ t: 'refresh', sessionId: 'first' }), { sessionId: 'first' });
		assert.deepEqual({ hosted: host.state().hosted, states: states.length, record: readFileSync(join(s.dir, SESSION_RECORD), 'utf8') }, before);
		assert.equal(asked(s).length, 1);
	} finally { await host.stop(); }
});

test('refresh for an id this daemon does not host is refused without asking any child', async t => {
	const s = runtimeSandbox(t, forkingPi([{ fork: 'second' }]));
	saveSessions(s.dir, [record(s, 'stopped', 1)]);
	const { host, command, folder } = hostIn(s);
	try {
		await command({ t: 'start', folder });
		for (const sessionId of ['nope', 'stopped']) await assert.rejects(command({ t: 'refresh', sessionId }), /not hosted/);
		assert.deepEqual(asked(s), []);
		assert.equal(host.state().hosted[0].sessionId, 'first');
	} finally { await host.stop(); }
});

test('a child that does not answer in time changes nothing; a later refresh still works', async t => {
	const s = runtimeSandbox(t, forkingPi(['silent', { fork: 'second' }]));
	const { host, command, folder } = hostIn(s);
	try {
		await command({ t: 'start', folder });
		const record = readFileSync(join(s.dir, SESSION_RECORD), 'utf8');
		t.mock.timers.enable({ apis: ['setTimeout'] });
		const late = command({ t: 'refresh', sessionId: 'first' });
		t.mock.timers.tick(SESSION_QUERY_MS);
		await assert.rejects(late, { message: 'pi did not report its session in time' });
		t.mock.timers.reset();
		assert.equal(host.state().hosted[0].sessionId, 'first');
		assert.equal(readFileSync(join(s.dir, SESSION_RECORD), 'utf8'), record);
		assert.deepEqual(await command({ t: 'refresh', sessionId: 'first' }), { sessionId: 'second' });
		assert.deepEqual(asked(s), ['host-state-1', 'host-state-2']);
	} finally { t.mock.timers.reset(); await host.stop(); }
});

test('nonsense answers to refresh change nothing and leave the session running', async t => {
	const nonsense = [
		{ same: true, success: false },
		{},
		{ data: { sessionId: 'bad id', sessionFile: '/x/bad.jsonl' } },
		{ data: { sessionId: 'other', sessionFile: 'relative.jsonl' } },
		{ data: { sessionId: 'other', sessionFile: '/x/other.txt' } },
		{ data: { sessionId: 'other', sessionFile: '/x/../other.jsonl' } },
		{ data: { sessionId: 'first', sessionFile: '/x/elsewhere.jsonl' } },
		{ data: { sessionId: 'older', sessionFile: '/x/older.jsonl' } }
	];
	const s = runtimeSandbox(t, forkingPi([...nonsense, { fork: 'second' }]));
	saveSessions(s.dir, [record(s, 'older', 1)]);
	const { host, command, folder, states } = hostIn(s);
	try {
		await command({ t: 'start', folder });
		const before = { hosted: host.state().hosted, states: states.length, record: readFileSync(join(s.dir, SESSION_RECORD), 'utf8') };
		for (const _ of nonsense) await assert.rejects(command({ t: 'refresh', sessionId: 'first' }), /unexpected session identity|existing session id/);
		assert.deepEqual({ hosted: host.state().hosted, states: states.length, record: readFileSync(join(s.dir, SESSION_RECORD), 'utf8') }, before);
		assert.deepEqual(await command({ t: 'refresh', sessionId: 'first' }), { sessionId: 'second' });
		assert.deepEqual(loadSessions(s.dir).map(r => r.sessionId).sort(), ['first', 'older', 'second']);
	} finally { await host.stop(); }
});

test('two refreshes for one child at once share one question and one change', async t => {
	const s = runtimeSandbox(t, forkingPi([{ fork: 'second' }, { fork: 'third' }]));
	const { host, command, folder, states, log } = hostIn(s);
	try {
		await command({ t: 'start', folder });
		const changes = states.length;
		const replies = await Promise.all([command({ t: 'refresh', sessionId: 'first' }), command({ t: 'refresh', sessionId: 'first' })]);
		assert.deepEqual(replies, [{ sessionId: 'second' }, { sessionId: 'second' }]);
		assert.equal(asked(s).length, 1);
		assert.equal(states.length, changes + 1);
		assert.equal(log.filter(l => l === 'hosted session changed id').length, 1);
		assert.deepEqual(host.state().hosted.map(h => h.sessionId), ['second']);
		assert.deepEqual(loadSessions(s.dir).map(r => r.sessionId).sort(), ['first', 'second']);
	} finally { await host.stop(); }
});

test('stopping a child while refresh is asking fails the refresh and changes no record', async t => {
	const s = runtimeSandbox(t, forkingPi(['silent']));
	const { host, command, folder } = hostIn(s);
	try {
		await command({ t: 'start', folder });
		const refresh = assert.rejects(command({ t: 'refresh', sessionId: 'first' }), /stopping/);
		await until(() => asked(s).length, 'question reached pi');
		assert.deepEqual(await command({ t: 'stop', sessionId: 'first' }), {});
		await refresh;
		await until(() => !host.children.size, 'pi stopped');
		assert.deepEqual(loadSessions(s.dir).map(r => r.sessionId), ['first']);
	} finally { await host.stop(); }
});

test('a record write that fails does not undo the change: the hosted id follows the child, the failure is logged once, the record is written later (P1-11)', async t => {
	const s = runtimeSandbox(t, forkingPi([{ fork: 'second' }]));
	const { host, command, folder, log } = hostIn(s);
	try {
		await command({ t: 'start', folder });
		const record = readFileSync(join(s.dir, SESSION_RECORD), 'utf8');
		chmodSync(s.dir, 0o500);
		try {
			assert.deepEqual(await command({ t: 'refresh', sessionId: 'first' }), { sessionId: 'second' });
			assert.deepEqual(host.state().hosted.map(h => h.sessionId), ['second'], 'the truth, not the record');
			await assert.rejects(command({ t: 'stop', sessionId: 'first' }), /not hosted/);
			assert.deepEqual(await command({ t: 'refresh', sessionId: 'second' }), { sessionId: 'second' });
			assert.equal(log.filter(l => l === 'failure: cannot update session record').length, 1, 'logged once');
		} finally { chmodSync(s.dir, 0o700); }
		assert.equal(readFileSync(join(s.dir, SESSION_RECORD), 'utf8'), record);
		assert.deepEqual(await command({ t: 'refresh', sessionId: 'second' }), { sessionId: 'second' });
		assert.deepEqual(loadSessions(s.dir).map(r => r.sessionId).sort(), ['first', 'second'], 'written at the next check');
		assert.deepEqual(await command({ t: 'stop', sessionId: 'second' }), {});
	} finally { chmodSync(s.dir, 0o700); await host.stop(); }
});

test('the daemon asks by itself: 2 s after a change, every 60 s, and on checkAll (reconnect); a missed hint heals (P1-10)', async t => {
	const s = runtimeSandbox(t, forkingPi([{ fork: 'second' }, { fork: 'third' }, { fork: 'third' }, { fork: 'fourth' }]));
	let now = Date.now();
	const { host, command, folder, log } = hostIn(s, () => now);
	try {
		await command({ t: 'start', folder });
		host.sweep();
		assert.deepEqual(asked(s), [], 'nothing before 60 s');
		now += CHECK_EVERY_MS;
		host.sweep();
		await until(() => host.state().hosted[0].sessionId === 'second', 'periodic check follows the fork');
		now += RECHECK_AFTER_CHANGE_MS - 1;
		host.sweep();
		assert.equal(asked(s).length, 1);
		now += 1;
		host.sweep();
		await until(() => host.state().hosted[0].sessionId === 'third', 'the check 2 s after a change finds the next fork');
		now += RECHECK_AFTER_CHANGE_MS;
		host.sweep();
		await until(() => asked(s).length === 3, 'checked again after that change');
		await until(() => !host.children.values().next().value.following, 'answer handled');
		now += RECHECK_AFTER_CHANGE_MS;
		host.sweep();
		assert.equal(asked(s).length, 3, 'no change, no 2 s check');
		host.checkAll();
		await until(() => host.state().hosted[0].sessionId === 'fourth', 'checkAll');
		assert.deepEqual(loadSessions(s.dir).map(r => r.sessionId).sort(), ['first', 'fourth', 'second', 'third'], 'every intermediate session is resumable');
		assert.equal(log.filter(l => l === 'hosted session changed id').length, 3);
	} finally { await host.stop(); }
});

const idlePi = `
	const file = process.argv[5] || join(process.cwd(), 'idle.jsonl');
	const id = 'idle';
	if (!process.argv[5]) writeFileSync(file, JSON.stringify({ type: 'session', id, cwd: process.cwd() }) + '\\n');
	state(id, file);
	process.stdin.on('end', () => process.disconnect());
	let race, pending;
	const gate = ${JSON.stringify(RELEASE_GATE)};
	process.on('message', m => {
		if (m.t === 'test-frame') { process.send(m.frame); process.send({ t: 'test-receipt' }); return; }
		if (m.t === 'test-race') { race = m.how; process.send({ t: 'test-receipt' }); return; }
		if (m.t !== gate) return;
		if (m.cancel) { if (pending === m.reqId) pending = undefined; return; }
		const reply = { t: gate, reqId: m.reqId, ...(m.commit ? { commit: true } : {}) };
		if (m.sessionId !== id || m.file !== file || !m.idle || (m.commit ? pending !== m.reqId : pending !== undefined)) {
			process.send({ ...reply, ok: false, error: 'not_available' }); return;
		}
		if (race === 'busy' && !m.commit) { race = undefined; process.send({ ...reply, ok: false, error: 'busy' }); return; }
		if (race === (m.commit ? 'commit activity' : 'activity')) {
			race = undefined;
			process.send({ t: ${JSON.stringify(HOSTED_ACTIVITY)} });
		}
		if (m.commit && (race === 'commit policy off' || race === 'commit policy invalid')) {
			writeFileSync(join(process.env.PI_CODING_AGENT_DIR, ${JSON.stringify(DAEMON_CONFIG)}), race.endsWith('invalid') ? '{' : JSON.stringify({
				version: 1, folders: [process.cwd()], capacity: 1, idleCloseMinutes: 0
			}));
			race = undefined;
		}
		pending = m.reqId;
		process.send({ ...reply, ok: true });
	});
	let input = '';
	process.stdin.on('data', b => {
		input += b;
		for (let i; (i = input.indexOf('\\n')) >= 0; input = input.slice(i + 1)) {
			const msg = JSON.parse(input.slice(0, i));
			if (msg.type !== 'get_state' || msg.id === 'host-state') continue;
			console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'get_state', success: true, data: { sessionId: id, sessionFile: file } }));
		}
	});
`;
const IDLE_MINUTE = 60_000;
const noHolds = { t: HOSTED_HOLDS, busy: false, dialog: false, shells: 0, subagents: 0, idleCompact: null };

async function idleHost(t, minutes = 1) {
	const s = runtimeSandbox(t, idlePi);
	const config = idleCloseMinutes => saveDaemonConfig(s.dir, { version: 1, capacity: 1, folders: [s.folder], idleCloseMinutes });
	config(minutes);
	let wall = 100, elapsed = 0;
	const f = hostIn(s, () => wall, () => elapsed);
	t.after(() => f.host.stop());
	const { sessionId } = await f.command({ t: 'start', folder: f.folder });
	const [child] = f.host.children;
	const send = msg => new Promise(resolve => {
		const receipt = frame => {
			if (frame.t !== 'test-receipt') return;
			child.proc.off('message', receipt);
			resolve();
		};
		child.proc.on('message', receipt);
		child.proc.send(msg);
	});
	const report = (fields = {}) => send({ t: 'test-frame', frame: { ...noHolds, ...fields } });
	const sweep = async ms => {
		elapsed += ms;
		f.host.sweep();
		await (child.idleClosing ?? child.following);
	};
	await report();
	return { ...f, child, sessionId, config, report, send, sweep, jumpWall: ms => { wall += ms; } };
}

for (const [name, fields] of [
	['busy', { busy: true }], ['dialog', { dialog: true }], ['shell', { shells: 1 }], ['subagent', { subagents: 1 }],
	['armed idle compaction', { idleCompact: 'armed' }], ['running idle compaction', { idleCompact: 'running' }],
]) test(`SessionHost: ${name} holds beyond the grace period; clearing it starts a full new clock`, async t => {
	const f = await idleHost(t);
	await f.report(fields);
	await f.sweep(IDLE_MINUTE * 4);
	assert.equal(f.child.releaseQueries, 0);
	if (fields.idleCompact === 'armed') {
		await f.report({ idleCompact: 'running' });
		await f.sweep(IDLE_MINUTE * 4);
		assert.equal(f.child.releaseQueries, 0);
	}
	await f.report();
	await f.sweep(IDLE_MINUTE - 1);
	assert.equal(f.child.releaseQueries, 0);
	await f.sweep(1);
	assert.deepEqual(f.log, ['session started', 'session closed when idle']);
	assert.deepEqual(f.states.at(-1).hosted, []);
});

for (const how of ['busy', 'activity', 'commit activity']) test(`SessionHost: gate ${how} race cancels EOF and starts a new grace period`, async t => {
	const f = await idleHost(t);
	await f.send({ t: 'test-race', how });
	await f.sweep(IDLE_MINUTE);
	assert.equal(f.child.releaseQueries, 1);
	assert.equal(f.child.proc.stdin.writableEnded, false);
	await f.sweep(IDLE_MINUTE - 1);
	assert.equal(f.child.releaseQueries, 1);
	await f.sweep(1);
	assert.equal(f.child.releaseQueries, 2);
	assert.equal(f.child.closedWhenIdle, true);
});

for (const state of ['off', 'invalid']) test(`SessionHost: changing policy to ${state} in the commit round trip cancels EOF`, async t => {
	const f = await idleHost(t);
	await f.send({ t: 'test-race', how: `commit policy ${state}` });
	await f.sweep(IDLE_MINUTE);
	assert.equal(f.child.releaseQueries, 1);
	assert.equal(f.child.proc.stdin.writableEnded, false);
	assert.equal(f.host.idleCloseMinutes, 0);
	await f.sweep(IDLE_MINUTE * 2);
	assert.equal(f.child.releaseQueries, 1, 'still off');
	f.config(1);
	await f.sweep(0);
	assert.equal(f.child.releaseQueries, 2);
	assert.equal(f.child.closedWhenIdle, true, 'the canceled gate admitted a retry');
});

test('SessionHost: wall-clock jumps do not spend or extend the idle grace', async t => {
	const f = await idleHost(t);
	f.jumpWall(IDLE_MINUTE * 20);
	await f.sweep(0);
	assert.equal(f.child.releaseQueries, 0);
	f.jumpWall(-IDLE_MINUTE * 10);
	await f.sweep(IDLE_MINUTE - 1);
	assert.equal(f.child.releaseQueries, 0);
	await f.sweep(1);
	assert.equal(f.child.closedWhenIdle, true);
});

test('SessionHost: live policy off, a panel command restarts the clock, and an idle close frees the slot and resumes the same file', async t => {
	const f = await idleHost(t, 0);
	await f.sweep(IDLE_MINUTE * 20);
	assert.equal(f.child.releaseQueries, 0, '0 is off');
	await f.command({ t: 'refresh', sessionId: f.sessionId });
	f.config(2);
	await f.sweep(IDLE_MINUTE);
	assert.equal(f.child.releaseQueries, 0);
	await f.send({ t: 'test-frame', frame: { t: HOSTED_ACTIVITY } });
	await f.sweep(IDLE_MINUTE * 2 - 1);
	assert.equal(f.child.releaseQueries, 0);
	await f.sweep(1);
	assert.equal(f.child.closedWhenIdle, true);
	assert.equal(f.host.children.size, 0);
	assert.equal((await f.command({ t: 'sessions', folder: f.folder })).sessions[0].sessionId, f.sessionId);
	assert.deepEqual(await f.command({ t: 'start', folder: f.folder, resume: f.sessionId }), { sessionId: f.sessionId });
	assert.equal([...f.host.children][0].file, f.child.file);
});
