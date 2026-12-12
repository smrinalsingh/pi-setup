// Linux, real pi and a PTY, but no model turns or non-loopback connections.
// Run explicitly: node --test test/remote-daemon/takeover-e2e.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { saveConfig } from '../../lib/remote-control/config.ts';
import { HOSTED_HOLDS } from '../../lib/remote-control/hosted-holds.ts';
import { daemonPath, daemonRequest, livePath, markerPath, probeSocket } from '../../lib/remote-control/takeover-local.mjs';
import { RELEASE_GATE } from '../../lib/remote-control/takeover.ts';
import { saveDaemonConfig } from '../../lib/remote-daemon/storage.mjs';
import { startHub, until } from './fake-hub.mjs';

const repo = resolve(import.meta.dirname, '../..');
const serveUrl = new URL('../../lib/remote-daemon/serve.mjs', import.meta.url).href;

function savedSession(dir, cwd, sessionId) {
	const bucket = join(dir, 'sessions', `--${cwd.slice(1).replaceAll('/', '-')}--`);
	mkdirSync(bucket, { recursive: true });
	const timestamp = new Date().toISOString();
	const file = join(bucket, `${timestamp.replace(/[:.]/g, '-')}_${sessionId}.jsonl`);
	const text = text => [{ type: 'text', text }];
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const entries = [
		{ type: 'session', version: 3, id: sessionId, timestamp, cwd },
		{ type: 'message', id: '00000001', parentId: null, timestamp,
			message: { role: 'user', content: text('saved question'), timestamp: Date.now() } },
		{ type: 'message', id: '00000002', parentId: '00000001', timestamp,
			message: { role: 'assistant', content: text('saved answer'), timestamp: Date.now(),
				api: 'openai-completions', provider: 'loopback', model: 'local', usage, stopReason: 'stop' } }
	];
	writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
	return file;
}

function launch(program, args, { cwd, env, ipc = false, capture = false }) {
	const p = spawn(program, args, { cwd, env, stdio: ['pipe', capture ? 'pipe' : 'ignore', 'pipe', ...(ipc ? ['ipc'] : [])] });
	let result, stderr = '', output = '';
	p.once('exit', (code, signal) => { result = { code, signal }; });
	p.once('error', error => { result = { error }; });
	p.stdin.on('error', () => {});
	p.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4096); });
	p.stdout?.on('data', chunk => { output += chunk.toString(); });
	const exit = (ms = 12000) => until(() => result, `${program} exit: ${stderr}`, ms);
	return { p, exit, output: () => output, async stop(signal, ms) {
		if (!result) {
			if (signal) p.kill(signal);
			else p.stdin.end();
		}
		try { return await exit(ms); }
		catch (err) {
			if (!result) p.kill('SIGKILL');
			await exit(2000);
			throw err;
		}
	} };
}

async function ok(peer, cmd) {
	const result = await peer.cmd(cmd);
	assert.equal(result.ok, true, result.error);
	return result.data;
}

async function waitOpen(socket, { mode, pid }) {
	const end = performance.now() + 12000;
	do {
		const { value } = await probeSocket(socket);
		if (value?.mode === mode && (pid === undefined || value.pid === pid)) return value;
		await sleep(25);
	} while (performance.now() < end);
	throw Error(`expected ${mode} live socket`);
}

// Pi may initialize thinking settings when it opens a fabricated session.
const transcript = file => readFileSync(file, 'utf8').trimEnd().split('\n').map(JSON.parse)
	.filter(entry => ['session', 'message', 'session_info'].includes(entry.type));

test('real Pi takeover: folders, start, resume, interrupted markers, release, both TUI Move routes, Detach and End', async t => {
	const root = mkdtempSync(join(tmpdir(), 'rc-takeover-'));
	const dir = join(root, 'agent'), project = join(root, 'project'), cwd = join(project, 'found');
	const home = join(root, 'home'), runtime = join(root, 'runtime');
	const env = {
		PATH: process.env.PATH, HOME: home, TMPDIR: root, XDG_RUNTIME_DIR: runtime,
		XDG_CACHE_HOME: join(root, 'cache'), TERM: 'xterm-256color', PI_CODING_AGENT_DIR: dir,
		PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_SUBAGENTS_TEMP_ROOT: join(root, 'subagents'),
		// Disable the launcher's managed-release cleanup before Pi's Node code starts.
		NODE_OPTIONS: '--import=data:text/javascript,delete%20process.env.PI_MANAGED_INSTALL_ROOT'
	};
	const hub = await startHub();
	let daemon, holder, tui;
	t.after(async () => {
		try {
			try { await Promise.all([holder?.stop('SIGTERM'), tui?.stop()]); }
			finally { await daemon?.stop('SIGTERM', 20000); }
		} finally {
			await hub.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
	for (const d of [dir, project, cwd, home, runtime]) mkdirSync(d, { mode: 0o700 });
	const sessionId = randomUUID(), file = savedSession(dir, cwd, sessionId);
	const socket = livePath(sessionId, env), marker = markerPath(dir, sessionId);
	const saved = transcript(file);
	saveConfig(join(dir, 'remote-control.json'), { version: 1, autoEnable: false, hubUrl: hub.url,
		deviceId: 'd_local', token: 'secret-local-only' });
	saveDaemonConfig(dir, { version: 1, capacity: 1, folders: [project], takeover: true });
	writeFileSync(join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'loopback', defaultModel: 'local',
		extensions: [join(repo, 'extensions/remote-control.ts')] }));
	writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { loopback: {
		baseUrl: hub.url + '/v1', api: 'openai-completions', apiKey: 'test', models: [{ id: 'local' }]
	} } }));
	daemon = launch(process.execPath, ['--input-type=module', '-e', `import { serve } from ${JSON.stringify(serveUrl)}; await serve();`], { cwd, env });
	const d = await hub.peer('/daemon');
	assert.ok(d.auth.caps.includes('takeover'));
	await until(() => existsSync(daemonPath(env)), 'scratch daemon socket');
	const found = await until(() => d.frames.findLast(f => f.t === 'state')?.folders.find(r => r.name === 'found'), 'nested folder discovered');
	assert.match(found.id, /^d[0-9a-f]{16}$/);
	assert.deepEqual([found.path, found.sessions, found.root], [cwd, 1, undefined]);
	assert.ok(found.lastUsedAt > 0);
	const listed = await ok(d, { t: 'folder_sessions', folder: found.id, limit: 1 });
	assert.equal(listed.total, 1);
	assert.equal(listed.next, null);
	assert.deepEqual(listed.sessions.map(r => [r.sessionId, r.folder, r.preview, r.open, r.hosted]), [[sessionId, found.id, 'saved question', false, false]]);
	const { sessionId: freshId } = await ok(d, { t: 'start', folder: found.id });
	const fresh = await hub.peer('/agent', freshId);
	assert.equal(fresh.auth.session.cwd, cwd);
	await until(() => d.frames.findLast(f => f.t === 'state')?.hosted.some(r => r.sessionId === freshId && r.folder === found.id), 'new child in found folder');
	await ok(d, { t: 'stop', sessionId: freshId });
	await until(() => fresh.closed, 'new child stopped');
	const resume = { t: 'resume', sessionId };
	const release = () => daemonRequest({ t: 'release', sessionId }, env);

	// A Pi outside the daemon holds the file. Give it a test-owned IPC pipe to exercise the exact
	// child-side admission window without racing the daemon's immediate EOF after the acknowledgment.
	const rpcArgs = ['--mode', 'rpc', '--session', file];
	holder = launch('pi', [...rpcArgs, '-e', join(import.meta.dirname, 'probe.ts')], { cwd, env: { ...env, PI_RC: '1', PI_RC_HOSTED: '1' }, ipc: true });
	const held = await waitOpen(socket, { mode: 'rpc', pid: holder.p.pid });
	assert.equal(held.file, file);
	const manualAgent = await hub.peer('/agent', sessionId);
	assert.deepEqual(manualAgent.auth.session.caps, ['rewind', 'dialogs', 'attachment_upload', 'attachment_receipts', 'model_defaults']);
	for (const t of ['detach', 'end']) assert.equal((await manualAgent.cmd({ t })).error, 'not_available');
	assert.equal((await d.cmd(resume)).error, 'in_use');
	const gateFrames = [];
	holder.p.on('message', value => gateFrames.push(value));
	const gate = { t: RELEASE_GATE, reqId: 1, sessionId, file };
	holder.p.send(gate);
	assert.equal((await until(() => gateFrames.find(f => f.reqId === 1), 'real Pi release acknowledgment')).ok, true);
	assert.equal((await manualAgent.cmd({ t: 'prompt', text: '/name not-admitted' })).error, 'busy');
	holder.p.send({ t: RELEASE_GATE, reqId: 1, cancel: true });
	holder.p.send({ ...gate, reqId: 2, file: file + '.other' });
	assert.equal((await until(() => gateFrames.find(f => f.reqId === 2), 'cancel processed, mismatched file refused')).error, 'not_available');
	await ok(manualAgent, { t: 'get_commands' });
	const idleGate = { ...gate, idle: true };
	const holds = async state => {
		const mark = gateFrames.length;
		holder.p.send({ t: 'test-idle-compaction', state });
		return until(() => gateFrames.slice(mark).find(f => f.t === HOSTED_HOLDS && f.idleCompact === state), `child holds: ${state}`);
	};
	await holds('armed');
	holder.p.send({ ...idleGate, reqId: 3 });
	assert.equal((await until(() => gateFrames.find(f => f.reqId === 3), 'idle gate checks armed compaction')).error, 'busy');
	await holds(null);
	holder.p.send({ ...idleGate, reqId: 4 });
	assert.equal((await until(() => gateFrames.find(f => f.reqId === 4), 'idle gate closes admission')).ok, true);
	assert.equal((await manualAgent.cmd({ t: 'prompt', text: '/name not-admitted' })).error, 'busy');
	await holds('running');
	holder.p.send({ ...idleGate, reqId: 4, commit: true });
	assert.equal((await until(() => gateFrames.find(f => f.reqId === 4 && f.commit), 'idle gate rechecks at commit')).error, 'busy');
	holder.p.send({ t: RELEASE_GATE, reqId: 4, cancel: true });
	await holds(null); // FIFO: the cancellation reopens admission before this report.
	await ok(manualAgent, { t: 'get_commands' });
	const signalled = await holder.stop('SIGTERM');
	assert.ok(signalled.code === 143 || signalled.signal === 'SIGTERM', JSON.stringify(signalled));
	assert.equal((await probeSocket(socket)).open, false);
	assert.equal(existsSync(marker), true, 'SIGTERM retains the marker');
	await until(() => d.frames.some(f => f.t === 'state' && f.interrupted?.some(r => r.sessionId === sessionId && r.preview === 'saved question')), 'interrupted listing');
	const beforeDismiss = readFileSync(file, 'utf8');
	assert.deepEqual(await ok(d, { t: 'dismiss_interrupted', sessionId }), {});
	assert.equal(existsSync(marker), false);
	assert.equal(readFileSync(file, 'utf8'), beforeDismiss, 'dismiss leaves the file unchanged');
	await until(() => d.frames.filter(f => f.t === 'state').at(-1)?.interrupted?.length === 0, 'interrupted row removed');

	holder = launch('pi', rpcArgs, { cwd, env });
	await waitOpen(socket, { mode: 'rpc', pid: holder.p.pid });
	assert.equal(existsSync(marker), true);
	assert.deepEqual(await holder.stop(), { code: 0, signal: null });
	assert.equal(existsSync(marker), false, 'clean RPC EOF removes the marker');

	assert.deepEqual(await ok(d, resume), { sessionId });
	const hosted = await hub.peer('/agent', sessionId);
	assert.notEqual(hosted, manualAgent);
	assert.equal(hosted.auth.session.mode, 'rpc');
	assert.equal(hosted.auth.session.file, file);
	await until(() => hosted.frames.some(f => f.t === 'snapshot' && JSON.stringify(f).includes('saved answer')), 'resumed transcript');
	assert.deepEqual(await release(), { file });
	assert.equal((await probeSocket(socket)).open, false, 'release returns only once the writer is gone');
	assert.equal(existsSync(marker), false, 'hosted release is a clean quit');
	await until(() => hosted.closed, 'released agent disconnected');

	tui = launch('python3', [join(repo, 'test/remote-control/tui-pty.py'), 'pi', '--no-approve', '--tui-mode', 'regular', '--rc', '--session', file], { cwd, env });
	const terminal = await hub.peer('/agent', sessionId);
	assert.equal(terminal.auth.session.mode, 'tui');
	assert.deepEqual(terminal.auth.session.caps, ['rewind', 'move', 'detach', 'end', 'dialogs', 'attachment_upload', 'attachment_receipts', 'model_defaults']);
	const terminalLive = await waitOpen(socket, { mode: 'tui' });
	const mark = terminal.frames.length;
	terminal.send({ t: 'cmd', reqId: 'move', cmd: { t: 'move' } });
	terminal.send({ t: 'cmd', reqId: 'prompt', cmd: { t: 'prompt', text: '/name not-admitted' } });
	const prompt = await until(() => terminal.frames.find(f => f.reqId === 'prompt'), 'prompt refused during Move');
	assert.deepEqual(prompt, { t: 'reply', reqId: 'prompt', ok: false, error: 'busy' });
	assert.deepEqual(await tui.exit(), { code: 0, signal: null });
	await until(() => terminal.closed, 'terminal agent disconnected');
	assert.deepEqual(terminal.frames.slice(mark).filter(f => f.reqId === 'move' || f.t === 'move_state'), [
		{ t: 'reply', reqId: 'move', ok: true, data: {} },
		{ t: 'move_state', state: 'waiting' },
		{ t: 'move_state', state: 'moving' }
	]);
	const moved = await hub.peer('/agent', sessionId);
	assert.notEqual(moved, terminal);
	assert.equal(moved.auth.session.mode, 'rpc');
	assert.equal(moved.auth.session.file, file);
	const newLive = await waitOpen(socket, { mode: 'rpc' });
	assert.notEqual(newLive.pid, terminalLive.pid);
	await until(() => d.frames.filter(f => f.t === 'state').at(-1)?.hosted.some(c => c.sessionId === sessionId), 'Move published as hosted');
	assert.deepEqual(await release(), { file });
	assert.equal((await probeSocket(socket)).open, false);
	await until(() => moved.closed, 'first moved child disconnected');

	const agentCount = () => hub.peers.filter(peer => peer.path === '/agent').length;
	const beforeUnattached = agentCount();
	tui = launch('python3', [join(repo, 'test/remote-control/tui-pty.py'), 'pi', '--no-approve', '--tui-mode', 'regular', '--session', file], { cwd, env });
	const unattached = await waitOpen(socket, { mode: 'tui' });
	const visible = await ok(d, { t: 'folder_sessions', folder: found.id, limit: 1 });
	assert.deepEqual(visible.sessions.map(r => [r.sessionId, r.open, r.hosted]), [[sessionId, true, false]]);
	assert.equal(agentCount(), beforeUnattached, 'terminal did not attach');
	const firstMoveFrame = d.frames.length;
	assert.deepEqual(await ok(d, { t: 'move', sessionId }), {});
	assert.deepEqual(await tui.exit(), { code: 0, signal: null });
	const movedFromUnattached = await hub.peer('/agent', sessionId);
	assert.equal(movedFromUnattached.auth.session.mode, 'rpc');
	assert.equal(movedFromUnattached.auth.session.file, file);
	assert.equal(agentCount(), beforeUnattached + 1, 'only the daemon child attached for this move');
	assert.notEqual((await waitOpen(socket, { mode: 'rpc' })).pid, unattached.pid);
	await until(() => d.frames.findLast(f => f.t === 'state')?.hosted.some(r => r.sessionId === sessionId), 'unattached terminal now hosted');
	const moveStates = d.frames.slice(firstMoveFrame).filter(f => f.t === 'state');
	assert.ok(moveStates.some(f => f.moves?.some(r => r.sessionId === sessionId && r.state === 'waiting')));
	assert.ok(moveStates.some(f => f.moves?.some(r => r.sessionId === sessionId && r.state === 'moving')));
	assert.deepEqual(moveStates.at(-1).moves, []);
	assert.deepEqual(await release(), { file });
	assert.equal((await probeSocket(socket)).open, false);
	await until(() => movedFromUnattached.closed, 'second moved child disconnected');

	// Save /rc on locally, then detach over the wire without quitting or changing that saved choice.
	// This TUI alone gets a test-controlled monotonic clock jump to exercise End's 120-second timeout.
	const jump = join(root, 'advance-end-clock'), clock = join(root, 'end-clock.mjs');
	writeFileSync(clock, `
		import { existsSync } from 'node:fs';
		const now = performance.now.bind(performance);
		performance.now = () => now() + (existsSync(${JSON.stringify(jump)}) ? 120000 : 0);
	`);
	const endEnv = { ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${pathToFileURL(clock).href}` };
	tui = launch('python3', [join(repo, 'test/remote-control/tui-pty.py'), '--capture', 'pi', '--no-approve', '--tui-mode', 'regular',
		'-e', join(repo, 'test/remote-control/probe-extension.ts'), '--session', file], { cwd, env: endEnv, capture: true });
	const detachedLive = await waitOpen(socket, { mode: 'tui' });
	await until(() => tui.output().includes('saved answer'), 'terminal transcript rendered');
	tui.p.stdin.write('/rc on\r');
	const detaching = await hub.peer('/agent', sessionId);
	const beforeDetach = readFileSync(file, 'utf8');
	assert.ok(beforeDetach.trimEnd().split('\n').map(JSON.parse).some(e => e.customType === 'rc' && e.data?.enabled === true));
	detaching.send({ t: 'cmd', reqId: 'detach', cmd: { t: 'detach' } });
	await until(() => detaching.closed, 'terminal detached');
	assert.deepEqual(detaching.frames.filter(f => f.reqId === 'detach' || f.t === 'bye'), [
		{ t: 'reply', reqId: 'detach', ok: true, data: {} },
		{ t: 'bye', reason: 'detach' }
	]);
	await until(() => tui.output().includes('Detached from Pi Remote. /rc on to attach again.'), 'terminal Detach receipt');
	assert.equal(readFileSync(file, 'utf8'), beforeDetach, 'Detach leaves the saved /rc choice alone');
	assert.equal((await waitOpen(socket, { mode: 'tui' })).pid, detachedLive.pid);
	assert.equal(existsSync(marker), true, 'Detach leaves the live marker in place');
	const listedDetached = await ok(d, { t: 'folder_sessions', folder: found.id, limit: 1 });
	assert.deepEqual(listedDetached.sessions.map(r => [r.sessionId, r.open, r.hosted]), [[sessionId, true, false]]);
	const beforeReload = agentCount();
	tui.p.stdin.write('/reload\r');
	await until(() => tui.output().includes('Reloaded'), 'terminal extensions reloaded');
	await sleep(1300); // Beyond the first socket retry; even reloading the saved /rc on must not reconnect.
	assert.equal(agentCount(), beforeReload);
	tui.p.stdin.write('/rc on\r');
	const ending = await hub.peer('/agent', sessionId);
	assert.notEqual(ending, detaching);
	assert.equal((await waitOpen(socket, { mode: 'tui' })).pid, detachedLive.pid, 'local /rc on attaches the same terminal');

	const busyEnd = async () => {
		const { t, ok, error } = await ending.cmd({ t: 'end' });
		assert.deepEqual({ t, ok, error }, { t: 'reply', ok: false, error: 'busy' });
	};
	tui.p.stdin.write('/rc settings\r');
	await until(() => tui.output().includes('Enable on new sessions'), 'terminal settings dialog opened');
	await busyEnd();
	const closingDialog = tui.output().length;
	tui.p.stdin.write('\x1b');
	await until(() => tui.output().length > closingDialog, 'terminal settings dialog closed');
	const afterDialog = tui.output().length;
	tui.p.stdin.write('unsent draft');
	await until(() => tui.output().slice(afterDialog).includes('unsent draft'), 'terminal editor contains draft');
	await busyEnd();
	tui.p.stdin.write('\x15/rc status\r'); // Ctrl+U clears the current draft.
	await until(() => tui.output().includes('Remote control: connected'), 'terminal editor cleared');

	const foreground = async label => {
		const started = `end-${label}-started`, release = `end-${label}-release`, finished = `end-${label}-finished`;
		// Hold the foreground command until the test allows it to finish (with a bounded fallback).
		tui.p.stdin.write(`!touch ${started}; i=0; while [ ! -e ${release} ] && [ "$i" -lt 240 ]; do sleep 0.05; i=$((i+1)); done; touch ${finished}\r`);
		await until(() => existsSync(join(cwd, started)), `foreground shell started: ${label}`);
		return {
			finished: () => existsSync(join(cwd, finished)),
			allowFinish: () => writeFileSync(join(cwd, release), ''),
			recorded: () => transcript(file).some(e => e.message?.role === 'bashExecution' && e.message.command?.includes(finished))
		};
	};
	const timingOut = await foreground('timeout');
	await ok(ending, { t: 'end' });
	assert.equal((await ending.cmd({ t: 'prompt', text: '/rc-probe not-admitted' })).error, 'busy');
	assert.equal((await ending.cmd({ t: 'rename', name: 'not-admitted' })).error, 'busy');
	assert.equal((await ending.cmd({ t: 'detach' })).error, 'busy');
	for (const t of ['get_commands', 'get_context', 'get_models']) await ok(ending, { t });
	const shellQuery = await ending.cmd({ t: 'shell_get', job: 'missing' });
	assert.equal(shellQuery.ok, false);
	assert.notEqual(shellQuery.error, 'busy', 'a passive shell query reaches its handler');
	writeFileSync(jump, '');
	await until(() => ending.frames.some(f => f.t === 'end_state' && f.state === 'failed' && f.reason === 'timeout'), 'End times out');
	assert.equal(ending.closed, false);
	assert.equal(timingOut.finished(), false, 'timeout does not stop the foreground shell');
	timingOut.allowFinish();
	await until(timingOut.recorded, 'timed-out shell finished and was recorded');
	await ok(ending, { t: 'prompt', text: '/rc-probe admitted-after-timeout' });
	await until(() => tui.output().includes('rc-probe ran: admitted-after-timeout'), 'panel prompt delivered after timeout');

	const settling = await foreground('settle'), beforeEnd = tui.output().length, endMark = ending.frames.length;
	ending.send({ t: 'cmd', reqId: 'end', cmd: { t: 'end' } });
	await until(() => ending.frames.some(f => f.reqId === 'end' && f.ok), 'End accepts during foreground shell');
	await sleep(350);
	assert.equal(ending.closed, false, 'End must wait for the foreground shell');
	assert.equal(settling.finished(), false);
	settling.allowFinish();
	assert.deepEqual(await tui.exit(), { code: 0, signal: null });
	assert.equal(settling.finished(), true);
	assert.equal(settling.recorded(), true);
	await until(() => ending.closed, 'ended terminal disconnected');
	assert.deepEqual(ending.frames.slice(endMark).filter(f => f.reqId === 'end' || f.t === 'end_state' || f.t === 'bye'), [
		{ t: 'reply', reqId: 'end', ok: true, data: {} },
		{ t: 'bye', reason: 'quit' }
	]);
	assert.match(tui.output().slice(beforeEnd), /\r?\nEnded from Pi Remote\.\r?\n/);
	assert.equal((await probeSocket(socket)).open, false);
	assert.equal(existsSync(marker), false, 'End is a clean quit');
	const listedEnded = await ok(d, { t: 'folder_sessions', folder: found.id, limit: 1 });
	assert.deepEqual(listedEnded.sessions.map(r => [r.sessionId, r.open, r.hosted]), [[sessionId, false, false]]);
	assert.deepEqual(transcript(file).filter(e => e.message?.role !== 'bashExecution'), saved,
		'handoffs and terminal controls do not add a model turn or rename the session');
	assert.equal(hub.turns(), 0);
});
