import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, opendirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { listenLocal, livePath, markerDirectory, markerPath, privateDirectory, probeSocket } from '../../lib/remote-control/takeover-local.mjs';
import { RELEASE_GATE } from '../../lib/remote-control/takeover.ts';
import { parseArgs } from '../../lib/remote-daemon/commands.mjs';
import { SessionHost } from '../../lib/remote-daemon/host.mjs';
import { folderFor, foundFolderId, parseDaemonConfig, commandOf } from '../../lib/remote-daemon/policy.mjs';
import { olderPiProcesses, processStart, waitForPredecessor } from '../../lib/remote-daemon/process.mjs';
import { loadDaemonConfig, saveDaemonConfig } from '../../lib/remote-daemon/storage.mjs';
import { FOLDER_SCAN_MS } from '../../lib/remote-daemon/takeover-store.mjs';
import { until } from './fake-hub.mjs';
import { runtimeSandbox } from './runtime-sandbox.mjs';

function saved(dir, sessionId, cwd, bucket = '--bucket--') {
	const folder = join(dir, 'sessions', bucket);
	mkdirSync(folder, { recursive: true });
	const file = join(folder, `timestamp_${sessionId}.jsonl`);
	writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd }) + '\n');
	return file;
}

const rpc = `
	const file = process.argv[5] || join(process.cwd(), 'timestamp_fresh.jsonl');
	if (!process.argv[5]) writeFileSync(file, '{}\\n');
	const id = file.split('/').at(-1).replace(/^timestamp_/, '').replace(/\\.jsonl$/, '');
	let buf = '';
	process.stdin.on('data', chunk => {
		buf += chunk;
		const i = buf.indexOf('\\n');
		if (i < 0) return;
		const msg = JSON.parse(buf.slice(0,i));
		buf = buf.slice(i+1);
		console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'get_state', success: true,
			data: { sessionId: id, sessionFile: file, isStreaming: msg.id !== 'host-state' && id === 'stream' } }));
	});
	let gateRequests = 0;
	process.on('message', ({ t, reqId, sessionId, file: requestedFile, cancel }) => {
		if (t !== ${JSON.stringify(RELEASE_GATE)} || cancel || sessionId !== id || requestedFile !== file) return;
		const busy = id === 'raced' && gateRequests++ === 0;
		process.send({ t, reqId, ok: !busy, ...(busy ? { error: 'busy' } : {}) });
	});
	process.stdin.on('end', () => process.disconnect());
	writeFileSync(join(process.env.HOME, 'launch'), JSON.stringify({ cwd: process.cwd(), env: process.env.PI_RC_TAKEOVER }));
`;

function hostFixture(t, takeover = true, body = rpc) {
	const s = runtimeSandbox(t, body);
	const cwd = join(s.folder, 'inside');
	mkdirSync(cwd);
	const config = { version: 1, capacity: 1, folders: [s.folder, cwd], takeover };
	saveDaemonConfig(s.dir, config);
	const log = [], states = [];
	let timeOffset = 0;
	const host = new SessionHost(s.dir, { env: s.env, now: () => Date.now() + timeOffset, log: line => log.push(line), changed: () => states.push(host.state()) });
	const command = async (cmd, pages = {}) => {
		let data;
		await host.command({ t: 'cmd', reqId: 'test', cmd }, { deadline: host.now() + 30000, checkPairing() {}, reply(r) { data = r; }, pages });
		return data;
	};
	const local = req => host.local(req, () => {});
	return { ...s, host, config, cwd, command, local, log, states, advance: ms => { timeOffset += ms; }, saved: id => saved(s.dir, id, cwd) };
}

test('takeover configuration is opt-in; new commands validate their own ids, cursor and no paths', () => {
	const config = { version: 1, folders: ['/tmp'] };
	assert.equal(parseDaemonConfig(config).takeover, undefined);
	assert.equal(parseDaemonConfig({ ...config, takeover: true }).takeover, true);
	assert.throws(() => parseDaemonConfig({ ...config, takeover: 'on' }), /boolean/);
	assert.deepEqual(parseArgs(['takeover', 'on']), { cmd: 'takeover', enabled: true });
	assert.deepEqual(parseArgs(['takeover', 'off']), { cmd: 'takeover', enabled: false });
	assert.throws(() => parseArgs(['takeover', 'on', 'later']));
	const parse = cmd => commandOf({ t: 'cmd', reqId: 'test', cmd });
	assert.deepEqual(parse({ t: 'resume', sessionId: 'id' }), { t: 'resume', sessionId: 'id' });
	assert.throws(() => parse({ t: 'resume', sessionId: '../id' }));
	assert.throws(() => parse({ t: 'resume', sessionId: 'id', file: '/some/path' }));
	assert.throws(() => parse({ t: 'recent', cursor: '/some/path' }));
	const folder = foundFolderId('/tmp/found');
	assert.deepEqual(parse({ t: 'start', folder }), { t: 'start', folder });
	assert.deepEqual(parse({ t: 'folder_sessions', folder, limit: 50 }), { t: 'folder_sessions', folder, limit: 50 });
	for (const limit of [0, 51, 1.5, '4', undefined]) assert.throws(() => parse({ t: 'folder_sessions', folder, limit }));
	assert.throws(() => parse({ t: 'folder_sessions', folder, limit: 1, cursor: '/path' }));
	assert.deepEqual(parse({ t: 'search', q: ' [] ' }), { t: 'search', q: ' [] ' });
	assert.equal(parse({ t: 'search', q: '🦊'.repeat(100) }).q, '🦊'.repeat(100));
	for (const q of ['', 'x'.repeat(101), '🦊'.repeat(101), 1]) assert.throws(() => parse({ t: 'search', q }));
	assert.deepEqual(parse({ t: 'move', sessionId: 'id' }), { t: 'move', sessionId: 'id' });
	assert.throws(() => parse({ t: 'move', sessionId: 'id', file: '/path' }));
});

test('SessionHost refuses takeover commands when off and keeps legacy commands available', async t => {
	const f = hostFixture(t, false);
	assert.equal(Object.hasOwn(f.host.state(), 'interrupted'), false);
	for (const cmd of [{ t: 'resume', sessionId: 'id' }, { t: 'dismiss_interrupted', sessionId: 'id' }, { t: 'recent' },
		{ t: 'move', sessionId: 'id' }, { t: 'search', q: 'id' }, { t: 'folder_sessions', folder: folderFor(f.cwd).id, limit: 20 }]) {
		await assert.rejects(f.command(cmd), /no_daemon/);
	}
	await assert.rejects(f.local({ t: 'hosted' }), /no_daemon/);
	assert.deepEqual(await f.command({ t: 'sessions', folder: folderFor(f.folder).id }), { sessions: [] });
});

test('SessionHost idle sweep never stops a live terminal session, even with takeover enabled', async t => {
	const f = hostFixture(t), sessionId = 'terminal-idle', file = f.saved(sessionId);
	const path = livePath(sessionId, f.env);
	privateDirectory(join(f.root, 'pi-rc'));
	privateDirectory(join(f.root, 'pi-rc/live'));
	const close = await listenLocal(path, undefined, { greeting: { v: 1, sessionId, file, pid: process.pid, mode: 'tui' } });
	try {
		f.advance(60 * 60_000);
		f.host.sweep();
		await assert.rejects(f.command({ t: 'stop', sessionId }), /not hosted/);
		assert.equal((await probeSocket(path)).value.mode, 'tui');
		assert.deepEqual(f.host.state().hosted, []);
		assert.ok(!f.log.includes('session closed when idle'));
	} finally { await f.host.stop(); await close(); }
});

test('SessionHost resume-by-id rejects ineligible, live and over-capacity files and hosts in the exact folder slot', async t => {
	const f = hostFixture(t);
	const name = 'resume-me', file = f.saved(name);
	f.saved('second');
	const path = livePath(name, f.env);
	privateDirectory(join(f.root, 'pi-rc'));
	privateDirectory(join(f.root, 'pi-rc/live'));
	const close = await listenLocal(path, undefined, { greeting: { v: 1, sessionId: name, file, pid: process.pid, mode: 'tui' } });
	const resume = sessionId => f.command({ t: 'resume', sessionId });
	try {
		await assert.rejects(resume('missing'), /not_available/);
		await assert.rejects(resume(name), /in_use/);
	} finally { await close(); }
	try {
		assert.deepEqual(await resume(name), { sessionId: name });
		assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'launch'), 'utf8')), { cwd: f.cwd, env: '1' });
		assert.equal(f.host.state().hosted[0].folder, folderFor(f.cwd).id);
		await assert.rejects(resume('second'), /busy/);
		assert.equal(f.host.children.size, 1);
	} finally { await f.host.stop(); }
});

test('SessionHost resumes a listed unique id past the browse scan cap, but refuses live or duplicate ids', async t => {
	const f = hostFixture(t), bucket = join(f.dir, 'sessions', '--bucket--');
	mkdirSync(bucket, { recursive: true });
	for (let i = 0; i < 10001; i++) writeFileSync(join(bucket, `timestamp_row_${i}.jsonl`), '');
	// Seed a valid header in an early directory entry without assuming the filesystem's order.
	const dir = opendirSync(bucket);
	const sessionId = dir.readSync().name.slice('timestamp_'.length, -'.jsonl'.length);
	dir.closeSync();
	const file = f.saved(sessionId), resume = { t: 'resume', sessionId };
	privateDirectory(markerDirectory(f.dir));
	writeFileSync(markerPath(f.dir, sessionId), JSON.stringify({ v: 1, sessionId, file }), { mode: 0o600 });
	try {
		const listed = await f.command({ t: 'search', q: sessionId });
		assert.equal(listed.partial, true);
		assert.deepEqual(listed.sessions.map(r => r.sessionId), [sessionId]);
		f.host.scanInterrupted();
		await f.host.interruptedPending;
		assert.deepEqual(f.host.state().interrupted.map(r => r.sessionId), [sessionId]);
		privateDirectory(join(f.root, 'pi-rc'));
		privateDirectory(join(f.root, 'pi-rc/live'));
		const close = await listenLocal(livePath(sessionId, f.env), undefined,
			{ greeting: { v: 1, sessionId, file, pid: process.pid, mode: 'tui' } });
		try { await assert.rejects(f.command(resume), /in_use/); }
		finally { await close(); }
		assert.deepEqual(await f.command(resume), { sessionId });
		await f.command({ t: 'stop', sessionId });
		saved(f.dir, sessionId, f.cwd, '--other--');
		await assert.rejects(f.command(resume), /not_available/);
	} finally {
		await f.host.foldersPending;
		await f.host.stop();
	}
});

test('SessionHost publishes folder changes on its minute scan and after start; start rechecks found paths', async t => {
	const f = hostFixture(t);
	const nested = join(f.cwd, 'discovered'), id = foundFolderId(nested);
	mkdirSync(nested);
	saved(f.dir, 'older', nested);
	try {
		await f.host.scanFolders();
		assert.equal(f.host.state().folders.find(r => r.id === id)?.sessions, 1);
		const changed = f.states.length;
		f.advance(FOLDER_SCAN_MS - 1000);
		saved(f.dir, 'newer', nested);
		await f.host.scanFolders();
		assert.equal(f.states.length, changed);
		assert.equal((await f.command({ t: 'search', q: 'newer' })).sessions.length, 0);
		assert.deepEqual(await f.command({ t: 'start', folder: id }), { sessionId: 'fresh' });
		assert.equal(JSON.parse(readFileSync(join(f.root, 'launch'), 'utf8')).cwd, nested);
		await f.host.foldersPending;
		assert.equal(f.host.state().folders.find(r => r.id === id)?.sessions, 2, 'start forces a scan before the next minute');
		assert.equal((await f.command({ t: 'folder_sessions', folder: id, limit: 1 })).total, 2);
		assert.deepEqual((await f.command({ t: 'search', q: 'newer' })).sessions.map(r => r.folder), [id]);
		await f.command({ t: 'stop', sessionId: 'fresh' });
		await f.host.foldersPending;
		const unchanged = f.states.length;
		f.advance(FOLDER_SCAN_MS);
		await f.host.scanFolders();
		assert.equal(f.states.length, unchanged, 'an identical folder list sends no state');
		renameSync(nested, join(f.cwd, 'moved'));
		symlinkSync(f.root, nested);
		await assert.rejects(f.command({ t: 'start', folder: id }), /folder/);
	} finally { await f.host.stop(); }
});

test('SessionHost refuses Start for a vanished or retargeted configured root before and after discovery', async t => {
	const f = hostFixture(t), rootId = folderFor(f.folder).id;
	const start = { t: 'start', folder: rootId }, other = join(f.root, 'not-configured');
	try {
		mkdirSync(other);
		saved(f.dir, 'foreign', other);
		await f.host.scanFolders();
		renameSync(f.folder, join(f.root, 'moved'));
		await assert.rejects(f.command(start), /not_available/);
		symlinkSync(other, f.folder);
		await assert.rejects(f.command(start), /not_available/);
		f.advance(FOLDER_SCAN_MS);
		await f.host.scanFolders();
		assert.equal(f.host.catalogue.folders.get(rootId).path, f.folder);
		assert.equal(f.host.state().folders.find(r => r.id === rootId).sessions, 0);
		assert.deepEqual((await f.command({ t: 'search', q: 'foreign' })).sessions, []);
		await assert.rejects(f.command(start), /not_available/);
		await assert.rejects(f.command({ t: 'resume', sessionId: 'foreign' }), /not_available/);
		assert.equal(existsSync(join(f.root, 'pids')), false);
	} finally { await f.host.stop(); }
});

test('SessionHost does not notify unchanged public state when a child fails before registration', async t => {
	const f = hostFixture(t, true, 'process.exit(1);');
	try {
		await f.host.scanFolders();
		const before = f.host.state(), notifications = f.states.length;
		await assert.rejects(f.command({ t: 'start', folder: folderFor(f.folder).id }));
		await until(() => f.log.includes('session failed'), 'unregistered child exit');
		assert.deepEqual(f.host.state(), before);
		assert.equal(f.states.length, notifications);
	} finally { await f.host.stop(); }
});

test('SessionHost includes foldersOmitted only when the advertised list is full', async t => {
	const f = hostFixture(t);
	assert.equal('foldersOmitted' in f.host.state(), false);
	for (let i = 0; i < 128; i++) {
		const cwd = join(f.cwd, `nested-${i}`);
		mkdirSync(cwd);
		saved(f.dir, `session-${i}`, cwd);
	}
	await f.host.scanFolders();
	assert.equal(f.host.state().folders.length, 128);
	assert.equal(f.host.state().foldersOmitted, 2);
});

test('SessionHost publishes and dismisses an interrupted marker without touching the session, and clears it on resume', async t => {
	const f = hostFixture(t);
	const sessionId = 'interrupted', file = f.saved(sessionId);
	const marker = markerPath(f.dir, sessionId);
	privateDirectory(markerDirectory(f.dir));
	const mark = () => writeFileSync(marker, JSON.stringify({ v: 1, sessionId, file }), { mode: 0o600 });
	try {
		mark();
		f.host.scanInterrupted();
		await f.host.interruptedPending;
		assert.deepEqual(f.host.state().interrupted.map(row => row.sessionId), [sessionId]);
		assert.deepEqual(await f.command({ t: 'dismiss_interrupted', sessionId }), {});
		assert.equal(existsSync(file), true);
		assert.equal(existsSync(marker), false);
		assert.deepEqual(f.host.state().interrupted, []);
		mark();
		assert.deepEqual(await f.command({ t: 'resume', sessionId }), { sessionId });
		assert.equal(existsSync(marker), false);
	} finally { await f.host.stop(); }
});

test('SessionHost release refuses a streaming child, then idle release waits for clean EOF exit and returns the file', async t => {
	const f = hostFixture(t);
	const quiet = f.saved('quiet');
	f.saved('stream');
	try {
		await f.command({ t: 'resume', sessionId: 'stream' });
		await assert.rejects(f.local({ t: 'release', sessionId: 'stream' }), /busy/);
		const { sessions } = await f.local({ t: 'hosted' });
		assert.deepEqual(sessions, [{ sessionId: 'stream', name: null, cwd: f.cwd, busy: true }]);
		await f.command({ t: 'stop', sessionId: 'stream' });
		await f.command({ t: 'resume', sessionId: 'quiet' });
		const child = [...f.host.children][0];
		assert.deepEqual(await f.local({ t: 'release', sessionId: 'quiet' }), { file: quiet });
		assert.equal(child.done, true);
		assert.equal(child.cancelStages, undefined, 'no SIGTERM/SIGKILL stages for release');
		assert.equal(f.host.children.size, 0);
		assert.deepEqual(await f.local({ t: 'hosted' }), { sessions: [] });
	} finally { await f.host.stop(); }
});

test('SessionHost release does not send EOF when the child becomes busy after get_state', async t => {
	const f = hostFixture(t);
	const file = f.saved('raced');
	try {
		await f.command({ t: 'resume', sessionId: 'raced' });
		const child = [...f.host.children][0];
		const release = () => f.local({ t: 'release', sessionId: 'raced' });
		await assert.rejects(release(), /busy/);
		assert.equal(child.activity.busy, false, 'get_state was idle; the child gate refused');
		assert.equal(child.proc.stdin.writableEnded, false);
		assert.deepEqual(await release(), { file });
		assert.equal(child.done, true);
	} finally { await f.host.stop(); }
});

test('waitForPredecessor requires both the original pid start time to disappear and the socket to close, with a deadline', async () => {
	let now = 0, checks = 0;
	const wait = over => waitForPredecessor({ pid: 123, started: '15', cancelled: () => false,
		now: () => now, pause: async ms => { now += ms; }, limit: 1000,
		startOf: () => now < 300 ? '15' : '16', isOpen: async () => { checks++; return now < 600; }, ...over });
	assert.equal(await wait(), true);
	assert.equal(now, 600);
	assert.equal(checks, 4, 'checks the socket only after the original PID is gone');
	now = 0;
	assert.equal(await wait({ startOf: () => '15', isOpen: async () => false }), false);
	assert.equal(now, 1000);
});

test('SessionHost move refuses ineligible or nonlive sessions and forwards terminal admission errors', async t => {
	const f = hostFixture(t), sessionId = 'local-terminal', file = f.saved(sessionId), path = livePath(sessionId, f.env);
	const move = id => f.command({ t: 'move', sessionId: id });
	await assert.rejects(move('unknown'), /not_available/);
	await assert.rejects(move(sessionId), /not_available/);
	privateDirectory(join(f.root, 'pi-rc'));
	privateDirectory(join(f.root, 'pi-rc/live'));
	const greeting = { v: 1, sessionId, file, pid: process.pid, mode: 'tui' };
	for (const mode of ['rpc', 'tui']) {
		const close = await listenLocal(path, undefined, { greeting: { ...greeting, mode } });
		try { await assert.rejects(move(sessionId), /not_available/); }
		finally { await close(); }
	}
	let error;
	const close = await listenLocal(path, request => {
		assert.deepEqual(request, { v: 1, t: 'move' });
		return error ? { ok: false, error } : { ok: true };
	}, { greeting });
	try {
		for (error of ['busy', 'blocked', 'not_available', 'no_daemon']) {
			await assert.rejects(move(sessionId), { message: error });
			assert.deepEqual(f.host.state().moves, [], 'refusal does not start a move');
		}
		error = undefined;
		assert.deepEqual(await move(sessionId), {});
		assert.deepEqual(f.host.state().moves, [{ sessionId, state: 'waiting' }]);
		await assert.rejects(move(sessionId), /busy/);
		const failure = { t: 'move_failed', sessionId, pid: process.pid, reason: 'busy' };
		await assert.rejects(f.local({ ...failure, pid: process.pid + 1 }), /not_available/);
		assert.deepEqual(await f.local(failure), {});
		assert.deepEqual(f.host.state().moves, [{ sessionId, state: 'failed', reason: 'busy' }]);
		f.advance(59000);
		f.host.sweep();
		assert.equal(f.host.state().moves.length, 1);
		f.advance(1000);
		f.host.sweep();
		assert.deepEqual(f.host.state().moves, []);
	} finally { await close(); await f.host.stop(); }
});

test('SessionHost caps move progress at 16 and times out a disappeared terminal', async t => {
	const f = hostFixture(t), close = [];
	privateDirectory(join(f.root, 'pi-rc'));
	privateDirectory(join(f.root, 'pi-rc/live'));
	try {
		for (let i = 0; i < 17; i++) {
			const sessionId = `terminal-${i}`, file = f.saved(sessionId);
			close.push(await listenLocal(livePath(sessionId, f.env), () => ({ ok: true }),
				{ greeting: { v: 1, sessionId, file, pid: process.pid, mode: 'tui' } }));
		}
		for (let i = 0; i < 16; i++) assert.deepEqual(await f.command({ t: 'move', sessionId: `terminal-${i}` }), {});
		await assert.rejects(f.command({ t: 'move', sessionId: 'terminal-16' }), /busy/);
		assert.equal(f.host.state().moves.length, 16);
		f.advance(126000);
		f.host.sweep();
		assert.ok(f.host.state().moves.every(row => row.state === 'failed' && row.reason === 'timeout'));
	} finally { await Promise.all(close.map(stop => stop())); await f.host.stop(); }
});

for (const [swap, title] of [
	[null, 'SessionHost move accepts an ancestor alias and adopt waits for the predecessor pid to exit'],
	['path', 'SessionHost adopt refuses a different path with the same id swapped in before exit'],
	['inode', 'SessionHost adopt refuses a different inode at the same path swapped in before exit']
]) test(title, async t => {
	const f = hostFixture(t);
	const sessionId = 'moving', file = f.saved(sessionId), path = livePath(sessionId, f.env);
	const alias = join(f.root, 'ancestor-alias');
	symlinkSync(f.root, alias);
	const terminalFile = swap ? file : join(alias, relative(f.root, file));
	const module = new URL('../../lib/remote-control/takeover-local.mjs', import.meta.url).href;
	privateDirectory(join(f.root, 'pi-rc'));
	privateDirectory(join(f.root, 'pi-rc/live'));
	const terminal = spawn(process.execPath, ['--input-type=module', '-e', `
		import { listenLocal } from ${JSON.stringify(module)};
		const [path, sessionId, file] = process.argv.slice(1);
		const close = await listenLocal(path, req => ({ ok: req?.v === 1 && req?.t === 'move' }),
			{ greeting: { v: 1, sessionId, file, pid: process.pid, mode: 'tui' } });
		process.stdin.once('data', async () => { await close(); console.log('unmarked'); });
		process.stdin.resume();
		console.log('ready');
	`, path, sessionId, terminalFile], { stdio: ['pipe', 'pipe', 'inherit'] });
	const exit = once(terminal, 'exit');
	try {
		await once(terminal.stdout, 'data');
		assert.ok(processStart(terminal.pid));
		const request = { t: 'adopt', sessionId, file: terminalFile, pid: terminal.pid };
		assert.deepEqual(await f.command({ t: 'move', sessionId }), {});
		assert.deepEqual(f.host.state().moves, [{ sessionId, state: 'waiting' }]);
		assert.deepEqual(await f.local({ ...request, check: true }), {});
		await assert.rejects(f.local({ ...request, pid: process.pid }), /not_available/);
		assert.deepEqual(await f.local(request), {});
		assert.deepEqual(f.host.state().moves, [{ sessionId, state: 'moving' }]);
		const receipt = once(terminal.stdout, 'data');
		terminal.stdin.write('unmark');
		await receipt;
		await sleep(250);
		assert.equal(existsSync(path), false);
		assert.equal(f.host.children.size, 0, 'socket alone is not proof of exit');
		if (swap) {
			renameSync(file, join(f.root, 'original.jsonl'));
			if (swap === 'inode') f.saved(sessionId);
			else saved(f.dir, sessionId, f.folder, '--other--');
		}
		terminal.stdin.end();
		assert.deepEqual(await exit, [0, null]);
		if (swap) {
			await until(() => f.host.state().moves.some(m => m.state === 'failed'), 'replacement file refused after exit');
			assert.deepEqual(f.host.state().moves, [{ sessionId, state: 'failed', reason: 'not_available' }]);
			assert.equal(existsSync(join(f.root, 'pids')), false);
		} else {
			await until(() => f.host.state().hosted.some(c => c.sessionId === sessionId), 'same id hosted after predecessor exit');
			assert.equal([...f.host.children][0].file, file);
			assert.deepEqual(f.host.state().moves, []);
			await assert.rejects(f.command({ t: 'move', sessionId }), /not_available/);
		}
	} finally {
		if (terminal.exitCode === null && terminal.signalCode === null) terminal.kill('SIGKILL');
		await exit;
		await f.host.stop();
	}
});

test('olderPiProcesses compares installed extension mtime with Linux process start time', async t => {
	const f = hostFixture(t);
	const proc = join(f.root, 'proc');
	mkdirSync(proc);
	writeFileSync(join(proc, 'stat'), `btime ${Math.floor(Date.now() / 1000) - 120}\n`);
	const extension = join(f.root, 'remote-control.ts');
	writeFileSync(extension, '');
	for (const [pid, ticks, script, state = 'S'] of [[3, 1, '/pi-coding-agent/dist/cli.js'], [4, 1e9, '/pi-coding-agent/dist/cli.js'],
		[5, 1, '/somewhere/unrelated.js'], [6, 1, '/pi-coding-agent/dist/cli.js', 'Z']]) {
		const folder = join(proc, String(pid));
		mkdirSync(folder);
		writeFileSync(join(folder, 'stat'), `${pid} (pi node) name) ${state} ${'0 '.repeat(18)}${ticks} 0\n`);
		writeFileSync(join(folder, 'cmdline'), `/bin/node\0${script}\0`);
	}
	assert.equal(olderPiProcesses({ root: proc, extension }), 1);
});

test('pi-rc takeover on/off only writes sandbox config and status reports it', t => {
	const f = hostFixture(t, false);
	assert.match(f.run(['takeover', 'on']), /Takeover is on/);
	assert.equal(loadDaemonConfig(f.dir).takeover, true);
	const status = f.run(['status']);
	assert.match(status, /Takeover: on\nPi processes older than the installed extension: \d+/);
	assert.match(status, /Roots: [^\n]+[\s\S]*Folders are found automatically/);
	assert.match(f.run(['takeover', 'off']), /Takeover is off/);
	assert.equal(loadDaemonConfig(f.dir).takeover, undefined);
	assert.deepEqual(loadDaemonConfig(f.dir).folders, f.config.folders);
});
