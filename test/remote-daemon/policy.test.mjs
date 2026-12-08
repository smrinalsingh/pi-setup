import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Activity, checkCapacity, commandOf, folderFor, IDLE_MS, parseDaemonConfig, previousSessions, remember, resumeRecord, stopStages } from '../../lib/remote-daemon/policy.mjs';

const folder = folderFor('/home/test/project', '/home/test').id;
const cmd = command => ({ t: 'cmd', reqId: 'request-1', cmd: command });
const start = { t: 'start', folder };
const sessionId = '01ab-12';
test('commandOf: the four intentions, no coercion or forwarding other fields', () => {
	for (const c of [start, { ...start, resume: sessionId }, { t: 'sessions', folder }, { t: 'stop', sessionId }]) assert.deepEqual(commandOf(cmd(c)), c);
});

test('commandOf: hostile envelopes and command fields', () => {
	const invalid = [null, [], 1, 'start', {}, { t: 'auth' }, { t: 'cmd', reqId: 'ok' }, { ...cmd(start), t: 'ping' }, { ...cmd(start), pid: 1 }, ...['', null, 1, {}, [], true, 'id\nlog', 'a'.repeat(129)].map(reqId => ({ ...cmd(start), reqId })), ...[null, [], 3, 'stop', {}, { t: 'bash', folder }, { t: 'start' }, ...[123, null, '', '/tmp', '..', 'f1', [], {}].map(folder => ({ t: 'start', folder })), ...['path', 'pid', 'cwd', 'command', 'args', 'env', 'prompt', 'token', 'flags', 'file', '__proto__', 'constructor'].map(key => ({ ...start, [key]: 'hostile' })), ...[false, null, {}, [], 3, '-flags', 'x/y', '..', 'a'.repeat(129), 'x\u0000x'].map(resume => ({ ...start, resume })), { t: 'sessions', folder, resume: sessionId }, { t: 'sessions', folder, pages: 20 }, { t: 'stop', sessionId, folder }, { t: 'stop', pid: 1 }, { t: 'stop', sessionId: 1 }].map(cmd)];
	for (const f of invalid) assert.throws(() => commandOf(f));
});

test('commandOf: refresh carries one session id and nothing else', () => {
	assert.deepEqual(commandOf(cmd({ t: 'refresh', sessionId })), { t: 'refresh', sessionId });
	for (const c of [{ t: 'refresh' }, { t: 'refresh', sessionId, folder }, { t: 'refresh', sessionId, file: '/x.jsonl' }, ...[1, null, '', '../x', 'a b', 'a'.repeat(129)].map(id => ({ t: 'refresh', sessionId: id }))]) assert.throws(() => commandOf(cmd(c)));
});

test('canonical folder ids are stable across reorder and do not disclose a mutable index', () => {
	const entry = folderFor('/home/test/project', '/home/test');
	assert.deepEqual(entry, { id: folder, name: 'project', path: '~/project' });
	assert.notEqual(folder, folderFor('/home/test/other/project', '/home/test').id);
	assert.equal(folderFor('/home/tester', '/home/test').path, '/home/tester');
	assert.equal(folderFor('/', '/home/test').name, '/');
});

test('parseDaemonConfig: limits, normalized absolute paths and fail-closed field checks', () => {
	const config = { version: 1, folders: ['/allowed'] };
	assert.equal(parseDaemonConfig(config).capacity, 4);
	for (const folders of [null, {}, [0], ['../elsewhere'], ['/good/../bad'], ['/one', '/one'], ['/trailing/'], ['/a\nb'], ['/a//b'], Array.from({ length: 33 }, (_, i) => '/p' + i), Array.from({ length: 20 }, (_, i) => '/' + i + 'a'.repeat(3900))]) assert.throws(() => parseDaemonConfig({ ...config, folders }));
	for (const capacity of [null, 0, -1, 17, 1.1, '4']) assert.throws(() => parseDaemonConfig({ ...config, capacity }));
	assert.throws(() => parseDaemonConfig({ ...config, version: 2 }));
	assert.throws(() => parseDaemonConfig({ ...config, env: {} }));
	assert.equal(parseDaemonConfig({ ...config, capacity: 16 }).capacity, 16);
});

test('capacity counts reservations, including children still starting or stopping', () => {
	assert.doesNotThrow(() => checkCapacity(3, 4));
	assert.throws(() => checkCapacity(4, 4), /capacity/);
	assert.throws(() => checkCapacity(5, 1), /capacity/);
});
const rec = i => ({
	sessionId: 'sid' + i,
	file: '/local/s' + i + '.jsonl',
	folder,
	name: null,
	startedAt: i,
	lastUsedAt: i
});

test('resume requires daemon ownership, same folder and no writer/reservation', () => {
	const r = rec(3),
		none = new Set();
	assert.equal(resumeRecord([r], r.sessionId, folder, none), r);
	assert.throws(() => resumeRecord([r], 'terminal-session', folder, none), /not a session/);
	assert.throws(() => resumeRecord([r], r.sessionId, 'different', none), /another folder/);
	assert.throws(() => resumeRecord([r], r.sessionId, folder, new Set([r.sessionId])), /already hosted/);
});

test('record caps at 200, preserves active ownership, lists only 20 newest stopped in folder and never leaks files', () => {
	const running = new Set(['sid0']);
	let records = [];
	for (let i = 0; i < 210; i++) records = remember(records, rec(i), running);
	assert.equal(records.length, 200);
	assert.ok(records.find(r => r.sessionId === 'sid0'));
	assert.ok(!records.find(r => r.sessionId === 'sid1'));
	records = remember(records, { ...rec(209), name: 'updated' }, running);
	assert.equal(records.length, 200);
	records = remember(records, { ...rec(210), folder: 'other' }, running);
	running.add('sid208');
	const offered = previousSessions(records, folder, running, () => true);
	assert.equal(offered.length, 20);
	assert.deepEqual(offered[0], { sessionId: 'sid209', name: 'updated', startedAt: 209, lastUsedAt: 209 });
	assert.equal(offered[1].sessionId, 'sid207');
});

test('idle: 12 hours idle even with viewers; receiving heartbeat/status alone is not use', () => {
	let t = 0;
	const a = new Activity(() => t);
	const footer = text => a.observe({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'rc', statusText: text });
	t = IDLE_MS - 1;
	footer('rc ●');
	assert.equal(a.expired(), false);
	t++;
	assert.equal(a.expired(), true);
	footer('rc ● 1');
	assert.equal(a.expired(), true);
	a.observe({ type: 'message_start' });
	assert.equal(a.expired(), false);
	t += IDLE_MS;
	footer('rc ○');
	assert.equal(a.expired(), true);
	a.observe({ type: 'agent_start' });
	t += IDLE_MS;
	a.observe({ type: 'agent_end' });
	assert.equal(a.expired(), false);
	a.observe({ type: 'agent_settled' });
	t += IDLE_MS;
	assert.equal(a.expired(), true);
	a.observe({ type: 'compaction_start' });
	t += IDLE_MS;
	assert.equal(a.expired(), false);
	a.observe({ type: 'compaction_end' });
	assert.equal(a.expired(), false);
});

test('stopStages: with a fake clock EOF immediately, TERM at 10s, KILL at 15s, never after exit', () => {
	for (const exitAt of [0, 10000, 15000]) {
		let now = 0;
		const due = new Map(),
			seen = [];
		const clock = { setTimeout(fn, ms) { due.set(fn, now + ms); return fn; }, clearTimeout(fn) { due.delete(fn); } };
		const advance = t => {
			now = t;
			for (const [fn, at] of due) if (at <= now) {
				due.delete(fn);
				fn();
			}
		};
		const cancel = stopStages(() => seen.push('EOF'), sig => seen.push(`${sig}@${now}`), clock);
		assert.deepEqual(seen, ['EOF']);
		if (!exitAt) cancel();
		advance(9999);
		assert.deepEqual(seen, ['EOF']);
		advance(10000);
		if (exitAt === 10000) cancel();
		advance(14999);
		assert.ok(!seen.some(s => s.includes('KILL')));
		advance(15000);
		cancel();
		assert.deepEqual(seen, ['EOF', ...(exitAt ? ['SIGTERM@10000'] : []), ...(exitAt === 15000 ? ['SIGKILL@15000'] : [])]);
	}
});
