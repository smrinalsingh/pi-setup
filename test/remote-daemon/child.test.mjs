import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { HostedPromptClient } from '../../lib/remote-control/remote-prompt.ts';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedChild, hostedEnv, RpcLines } from '../../lib/remote-daemon/child.mjs';
import { Activity } from '../../lib/remote-daemon/policy.mjs';
import { startHub, until } from './fake-hub.mjs';

test('hostedEnv: fixed attachment, absolute PATH, no inherited child flags; retain the sandbox temp root', () => {
	const env = {
		PI_RC: '0',
		PI_RC_HOSTED: '0',
		PI_SUBAGENT_CHILD: '1',
		PI_SUBAGENT_OTHER: 'bad',
		PI_SUBAGENTS_TEST_RUNNER: 'bad',
		PI_SUBAGENTS_TEMP_ROOT: '/sandbox',
		PATH: '.:/bin::relative:/usr/bin',
		OTHER: 'keep'
	};
	assert.deepEqual(hostedEnv(env, '/agent'), {
		PI_RC: '1',
		PI_RC_HOSTED: '1',
		PI_SUBAGENTS_TEMP_ROOT: '/sandbox',
		PI_CODING_AGENT_DIR: '/agent',
		PATH: '/bin:/usr/bin',
		OTHER: 'keep'
	});
});

test('RpcLines splits at LF only, supports split UTF-8/CRLF, ignores diagnostics, bounds even unterminated lines', () => {
	const seen = [],
		lines = new RpcLines(r => seen.push(r), 64);
	const msg = { k: '🌲\u2028\u2029' };
	const wire = Buffer.from('diagnostic\n' + JSON.stringify(msg) + '\r\n{}\n');
	for (const byte of wire) lines.push(Buffer.from([byte]));
	assert.deepEqual(seen, [msg, {}]);
	lines.push(Buffer.alloc(64, 65));
	lines.push(Buffer.from('b'));
	assert.equal(lines.buf.length, 0); // don't retain the oversize prefix while waiting for LF
	lines.push(Buffer.from('{}\n' + 'z'.repeat(65) + '\n{"after":true}\n'));
	assert.deepEqual(seen, [msg, {}, { after: true }]);
	assert.ok(lines.buf.length <= 64);
});

function promptChild(idleNow) {
	const writes = [];
	const child = Object.assign(Object.create(HostedChild.prototype), {
		promptQueries: 0,
		promptAdmissions: new Map(),
		pendingPrompts: new Map(), latePromptDispositions: new Map(),
		inputQueue: [], controlBytes: 0, promptBytes: 0,
		activity: new Activity(Date.now, idleNow),
		proc: { stdin: { write: (line, done) => writes.push({ line, done }) } },
		fail(reason) { assert.fail(reason); }
	});
	let requestId = 0;
	const submit = prompt => {
		const id = ++requestId;
		const error = child.admitPrompt({ ...prompt, id });
		if (!error) child.dispatchPrompt(id);
		return error;
	};
	return { child, writes, submit };
}

test('HostedChild matches prompt dispositions and transfers a dispatched hold to agent_start', () => {
	const { child, writes, submit } = promptChild();
	const images = [{ type: 'image', data: 'abc', mimeType: 'image/png' }];
	for (const disposition of ['started', 'queued', 'handled', 'failed']) {
		submit({ message: 'prompt', images, streamingBehavior: 'followUp' });
		const { line, done } = writes.shift();
		done();
		const wrote = JSON.parse(line);
		assert.deepEqual(wrote, { id: `host-prompt-${child.promptQueries}`, type: 'prompt', message: 'prompt', images, streamingBehavior: 'followUp' });
		const response = { type: 'response', command: 'prompt', id: wrote.id, success: true };
		child.record(response);
		child.record({ ...response, id: 'other', data: { disposition: 'started' } });
		assert.equal(child.pendingPrompts.size, 1);
		child.record(disposition === 'failed' ? { ...response, success: false } : { ...response, data: { disposition } });
		assert.equal(child.pendingPrompts.size, 0);
	}
	submit({ message: 'dispatched' });
	submit({ message: 'still buffered' });
	child.record({ type: 'agent_start' });
	assert.equal(child.pendingPrompts.size, 2, 'the start with a matching disposition does not release another prompt');
	child.record({ type: 'agent_settled' });
	child.record({ type: 'agent_start' });
	assert.deepEqual([...child.pendingPrompts.keys()], ['host-prompt-6'], 'the daemon-buffered prompt is not released');
	assert.equal(child.activity.busy, true);
	child.clearInput();
});

test('HostedChild can report a handled attachment after its idle hold expired', () => {
	let elapsed = 0;
	const { child, writes, submit } = promptChild(() => elapsed);
	const dispositions = [];
	Object.assign(child.proc, { connected: true, send: frame => dispositions.push(frame) });
	child.activity.reportHolds({ busy: false, dialog: false, shells: 0, subagents: 0, idleCompact: null });
	submit({ message: 'slow input hook', observeDisposition: true });
	const { line, done } = writes.shift();
	done();
	assert.equal(child.releaseBusy(), true);
	elapsed += 120_000;
	assert.equal(child.releaseBusy(), false);
	assert.deepEqual(dispositions, [], 'idle accounting cannot dispose of pins');
	child.record({ type: 'response', command: 'prompt', id: JSON.parse(line).id, success: true, data: { disposition: 'handled' } });
	assert.deepEqual(dispositions, [{ t: 'hosted-prompt', op: 'disposition', id: 1, error: 'discarded' }]);
	child.clearInput();
});

test('HostedChild does not correlate old prompt dispositions to reused ids after hello', () => {
	let elapsed = 0;
	const { child, writes, submit } = promptChild(() => elapsed);
	const responses = [];
	Object.assign(child.proc, { connected: true, send: frame => responses.push(frame) });
	child.activity.reportHolds({ busy: false, dialog: false, shells: 0, subagents: 0, idleCompact: null });
	const dispatchedId = () => {
		const { line, done } = writes.shift();
		done();
		return JSON.parse(line).id;
	};
	submit({ message: 'old timed-out upload', observeDisposition: true });
	const late = dispatchedId();
	elapsed += 120_000;
	assert.equal(child.releaseBusy(), false);
	submit({ message: 'old upload with its hold intact', observeDisposition: true });
	const pending = dispatchedId();

	child.promptMessage({ op: 'hello' });
	child.promptMessage({ op: 'submit', id: 1, message: 'new upload reuses IPC id 1', observeDisposition: true });
	child.promptMessage({ op: 'dispatch', id: 1 });
	const current = dispatchedId();
	assert.deepEqual(responses.splice(0).map(frame => frame.op), ['ready', 'reply']);
	assert.ok(child.pendingPrompts.has(pending), 'hello leaves idle accounting intact');
	const handled = id => child.record({ type: 'response', command: 'prompt', id, success: true, data: { disposition: 'handled' } });
	handled(late);
	handled(pending);
	assert.deepEqual(responses, [], 'neither old disposition is sent to the new client');
	handled(current);
	assert.deepEqual(responses, [{ t: 'hosted-prompt', op: 'disposition', id: 1, error: 'discarded' }]);
	child.clearInput();
});

test('HostedChild requires 120 seconds continuously idle without pending messages to expire a prompt hold', () => {
	let elapsed = 0;
	const { child, writes, submit } = promptChild(() => elapsed);
	child.activity.reportHolds({ busy: false, dialog: false, shells: 0, subagents: 0, idleCompact: null });
	submit({ message: 'deferred' });
	writes.shift().done();
	elapsed += 119_999;
	child.record({ type: 'queue_update', steering: ['queued'] });
	elapsed += 120_000;
	assert.equal(child.releaseBusy(), true);
	assert.equal(child.pendingPrompts.size, 1);
	child.record({ type: 'queue_update', steering: [] });
	elapsed += 119_999;
	assert.equal(child.releaseBusy(), true);
	elapsed++;
	assert.equal(child.releaseBusy(), false);
	assert.equal(child.activity.lastIdleReset, elapsed, 'expiration starts a fresh idle-close grace');
});

test('HostedChild refuses an oversized or backlogged prompt without using the control queue budget', () => {
	const { child, writes, submit } = promptChild();
	const cap = 16 * 1024 * 1024;
	const overhead = Buffer.byteLength(JSON.stringify({ id: 'host-prompt-1', type: 'prompt', message: '' }) + '\n');
	assert.equal(child.admitPrompt({ id: 10, message: 'x'.repeat(cap - overhead) }), undefined);
	assert.equal(writes.length, 0, 'the frame is reserved but has not been dispatched to Pi');
	assert.equal(submit({ message: 'overflow' }), 'prompt queue is full');
	child.dispatchPrompt(10);
	assert.equal(writes[0].line.length, cap);
	child.write({ type: 'get_state' });
	assert.equal(child.inputQueue.length, 2);
	writes.shift().done();
	assert.deepEqual(JSON.parse(writes[0].line), { type: 'get_state' });
	writes.shift().done();
	assert.equal(submit({ message: 'x'.repeat(cap - overhead + 1) }), 'prompt is too large');
	assert.equal(child.pendingPrompts.size, 1, 'only the admitted prompt started a hold');
	assert.equal(submit({ message: 'next' }), undefined);
	writes.shift().done();
});

test('a child that cannot return get_state rejects start on its deadline and is reaped (short injected deadline)', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-rc-stall-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const hub = await startHub();
	t.after(() => hub.stop());
	const dir = join(root, 'agent'),
		sub = join(root, 'sub'),
		pi = join(root, 'stalled-pi');
	mkdirSync(dir);
	mkdirSync(sub);
	writeFileSync(join(dir, 'remote-control.json'), JSON.stringify({ version: 1, hubUrl: hub.url, deviceId: 'd_local', token: 'secret-local-only' }), { mode: 0o600 });
	// Model a session_start handler which never becomes ready. EOF still releases this fixture.
	writeFileSync(pi, '#!/usr/bin/env node\nprocess.stdin.resume();');
	chmodSync(pi, 0o700);
	const c = new HostedChild({
		pi,
		env: hostedEnv({ PATH: process.env.PATH, HOME: root, TMPDIR: root, PI_SUBAGENTS_TEMP_ROOT: sub }, dir),
		cwd: root,
		folder: 'f',
		deadline: Date.now() + 100
	});
	try {
		await assert.rejects(c.ready, /did not become ready/);
		await c.exited;
		assert.ok(c.done);
	} finally {
		await c.stop();
	}
});

test('HostedChild cancels a startup dialog immediately and an unacknowledged dialog after 2 s', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-rc-dialog-ack-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pi = join(root, 'fake-pi');
	const file = join(root, 'records');
	writeFileSync(pi, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const now = Date.now;
const send = rec => process.stdout.write(JSON.stringify(rec) + '\\n');
const record = rec => appendFileSync(${JSON.stringify(file)}, JSON.stringify({ ...rec, at: now() }) + '\\n');
const dialog = id => send({ type: 'extension_ui_request', id, method: 'select', title: 'Pick', options: ['one'] });
process.on('message', m => {
	record({ ipc: m });
	if (m.op === 'open') process.send({ ...m, op: 'answer', answer: { value: 'one' } }); // No ack.
});
createInterface({ input: process.stdin }).on('line', line => {
	const rec = JSON.parse(line);
	if (rec.type === 'get_state') {
		send({ id: rec.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'fixture', sessionFile: '/fixture.jsonl' } });
		dialog('later');
	} else {
		record({ rpc: rec });
		if (rec.id === 'later') {
			process.send({ t: 'remote-control:dialog', op: 'ack', id: rec.id });
			process.send({ t: 'remote-control:dialog', op: 'answer', id: rec.id, answer: { value: 'one' } });
		}
	}
}).on('close', () => process.exit(0));
dialog('startup');
`, { mode: 0o700 });
	const child = new HostedChild({ pi, env: { PATH: process.env.PATH }, cwd: root, folder: 'fixture' });
	const log = () => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
	try {
		await child.ready;
		await until(() => log().some(e => e.ipc?.op === 'fallback') && log().some(e => e.rpc?.id === 'later'), '2 s dialog ack fallback');
		const entries = log();
		assert.deepEqual(entries.filter(e => e.rpc).map(e => e.rpc), ['startup', 'later'].map(id => ({ type: 'extension_ui_response', id, cancelled: true })));
		const opened = entries.find(e => e.ipc?.op === 'open');
		assert.equal(opened.ipc.id, 'later');
		assert.ok(entries.find(e => e.rpc?.id === 'later').at >= opened.ipc.ackBy - 5);
		assert.equal(child.dialogs.size, 0);
	} finally { await child.stop(); }
});

test('HostedChild resets the 30 s stdin stall deadline after a write drains', t => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const writes = [];
	const child = Object.assign(Object.create(HostedChild.prototype), {
		inputQueue: [],
		controlBytes: 0,
		proc: { stdin: { write: (_line, done) => writes.push(done) } },
		fail(reason) { this.failure = reason; }
	});
	child.write({ id: 'first', type: 'get_state' });
	t.mock.timers.tick(15_000);
	child.write({ id: 'second', type: 'get_state' });
	t.mock.timers.tick(14_999);
	assert.equal(child.failure, undefined);
	assert.equal(writes.length, 1, 'only one write is in flight');
	writes.shift()();
	assert.equal(writes.length, 1);
	t.mock.timers.tick(15_000);
	child.write({ id: 'third', type: 'get_state' });
	t.mock.timers.tick(14_999);
	assert.equal(child.failure, undefined);
	t.mock.timers.tick(1);
	assert.equal(child.failure, 'pi input stalled');
});

test('HostedChild drains two maximum-size escaped dialog answers and a state query in order', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-rc-dialog-drain-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pi = join(root, 'fake-pi');
	const file = join(root, 'records');
	writeFileSync(pi, `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const send = rec => process.stdout.write(JSON.stringify(rec) + '\\n');
const value = id => (id === 'first' ? '\\u0000' : '\\u0001').repeat(256 * 1024);
const input = createInterface({ input: process.stdin });
process.on('message', m => {
	if (m.resume) input.resume();
	if (m.op !== 'open') return;
	process.send({ t: m.t, op: 'ack', id: m.id });
	process.send({ t: m.t, op: 'answer', id: m.id, answer: { value: value(m.id) } });
	if (m.id === 'second') process.send({ answersSent: true });
});
input.on('line', line => {
	const rec = JSON.parse(line);
	if (rec.type === 'get_state') {
		if (rec.id !== 'host-state') appendFileSync(${JSON.stringify(file)}, 'query\\n');
		send({ id: rec.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 'fixture', sessionFile: '/fixture.jsonl' } });
		if (rec.id === 'host-state') {
			input.pause();
			for (const id of ['first', 'second']) send({ type: 'extension_ui_request', id, method: 'editor', title: id });
		}
	} else appendFileSync(${JSON.stringify(file)}, rec.id + ':' + (rec.type === 'extension_ui_response' && rec.value === value(rec.id)) + '\\n');
}).on('close', () => process.exit(0));
`, { mode: 0o700 });
	const child = new HostedChild({ pi, env: { PATH: process.env.PATH }, cwd: root, folder: 'fixture' });
	let answersSent = false;
	child.proc.on('message', m => { if (m.answersSent) answersSent = true; });
	try {
		await child.ready;
		await until(() => answersSent, 'two answers sent while stdin is paused');
		assert.ok(!child.stopping, child.failure);
		assert.ok(!existsSync(file), 'the child has not read either answer yet');
		const query = child.currentSession();
		child.proc.send({ resume: true });
		assert.deepEqual(await query, { sessionId: 'fixture', file: '/fixture.jsonl', name: null });
		assert.equal(readFileSync(file, 'utf8'), 'first:true\nsecond:true\nquery\n');
		assert.equal(child.dialogs.size, 0);
	} finally {
		if (child.proc.connected) child.proc.send({ resume: true }, () => {});
		await child.stop();
	}
});

test('a cancelled attachment after reservation discards the daemon prompt before dispatch', async () => {
	const { child, writes } = promptChild();
	const channel = new EventEmitter();
	const fromDaemon = [];
	child.proc.connected = channel.connected = true;
	child.proc.send = message => fromDaemon.push(message);
	channel.send = (message, sent) => { child.promptMessage(message); sent(); return true; };
	const client = new HostedPromptClient(channel);
	const hello = client.connect();
	channel.emit('message', fromDaemon.shift());
	await hello;
	let cancelled = false;
	const sent = client.submit('Read this\nAttached file: /inbox/file.txt (text/plain, 1 bytes)', 'followUp', () => {
		if (cancelled) throw new Error('upload cancelled');
	});
	assert.equal(child.promptAdmissions.size, 1);
	assert.ok(child.promptBytes > 0);
	assert.equal(writes.length, 0);
	cancelled = true; // the hub cancelled while its local daemon's reservation reply was in flight
	channel.emit('message', fromDaemon.shift());
	await assert.rejects(sent, /upload cancelled/);
	assert.equal(child.promptAdmissions.size, 0);
	assert.equal(child.pendingPrompts.size, 0);
	assert.equal(child.promptBytes, 0);
	assert.equal(writes.length, 0);
	assert.equal(client.admitting, false);
	client.close();
});

test('definitive hosted input dispositions retire attachment pins but starting or queueing does not', async () => {
	const { child, writes } = promptChild();
	const channel = new EventEmitter();
	const fromDaemon = [];
	child.proc.connected = channel.connected = true;
	child.proc.send = msg => fromDaemon.push(msg);
	channel.send = (msg, sent) => { child.promptMessage(msg); sent(); return true; };
	const client = new HostedPromptClient(channel);
	const boot = client.connect();
	channel.emit('message', fromDaemon.shift());
	await boot;
	for (const disposition of ['started', 'queued', 'handled', 'failed']) {
		let pinned = true;
		const admitted = client.submit('Attachment', undefined, undefined, () => { pinned = false; });
		channel.emit('message', fromDaemon.shift());
		await admitted;
		const { line, done } = writes.shift();
		done();
		assert.equal(pinned, true);
		child.record({ type: 'response', command: 'prompt', id: JSON.parse(line).id, success: disposition !== 'failed', data: { disposition } });
		channel.emit('message', fromDaemon.shift());
		assert.equal(pinned, disposition === 'started' || disposition === 'queued');
	}
	client.close();
});
