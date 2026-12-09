import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { saveConfig } from '../../lib/remote-control/config.ts';
import { DAEMON_CONFIG, SESSION_RECORD, findPi, saveDaemonConfig } from '../../lib/remote-daemon/storage.mjs';
import { STATUS_FILE } from '../../lib/remote-daemon/status.mjs';
import { sandbox } from './service-sandbox.mjs';
import { startHub, until } from './fake-hub.mjs';

const repo = resolve(import.meta.dirname, '../..');
// The pi shell launcher exports this again. Clear it at Node startup, before managed-install cleanup.
const noManagedCleanup = '--import=data:text/javascript,delete%20process.env.PI_MANAGED_INSTALL_ROOT';
test('real pi and foreground pi-rc: paired routes, capacity, answered dialogs, turn, reconnect, resume, shutdown and self-exit', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-rc-core-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, 'agent'),
		folder = join(root, 'project'),
		subroot = join(root, 'subagents');
	for (const d of [dir, folder, subroot]) mkdirSync(d);
	let hub = await startHub();
	t.after(() => hub.stop());
	const cfg = { version: 1, capacity: 1, folders: [folder] };
	const env = {
		PATH: process.env.PATH,
		HOME: root,
		TMPDIR: root,
		XDG_CACHE_HOME: join(root, 'cache'),
		PI_CODING_AGENT_DIR: dir,
		PI_SUBAGENTS_TEMP_ROOT: subroot,
		PI_OFFLINE: '1', NODE_OPTIONS: noManagedCleanup
	};
	function launch(shortIdle = false) {
		const module = new URL('../../lib/remote-daemon/serve.mjs', import.meta.url).href;
		const args = shortIdle ? ['--experimental-strip-types','--input-type=module','-e',`import { serve } from ${JSON.stringify(module)}; await serve({ idleMs: 500 });`] : ['serve'];
		const p = spawn(shortIdle ? process.execPath : join(repo, 'bin/pi-rc'), args, { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
		let log = '';
		p.stderr.on('data', chunk => {
			log = (log + chunk.toString()).slice(-8192);
		});
		const exit = once(p, 'exit');
		const stop = async (signal = 'SIGTERM') => {
			if (p.exitCode === null && !p.signalCode) p.kill(signal);
			await exit;
		};
		return { p, log: () => log, exit, stop };
	}
	async function refusesStartup(reason) {
		const daemon = launch();
		let timer;
		try {
			const timeout = new Promise((_, reject) => {
				timer = setTimeout(() => reject(Error('startup should have been refused')), 6000);
			});
			assert.deepEqual(await Promise.race([daemon.exit, timeout]), [78, null]);
			assert.match(daemon.log(), reason);
		} finally {
			clearTimeout(timer);
			await daemon.stop();
		}
	}
	const device = await (await fetch(hub.url + '/pair', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ code: 'TEST-K7QF', name: 'test' })
	})).json();
	saveConfig(join(dir, 'remote-control.json'), { version: 1, autoEnable: false, hubUrl: hub.url, ...device });
	await refusesStartup(/remote-daemon.json is missing/);
	saveDaemonConfig(dir, { ...cfg, folders: [] });
	await refusesStartup(/no folders/);
	saveDaemonConfig(dir, cfg);
	writeFileSync(join(dir, 'settings.json'), JSON.stringify({
		defaultProvider: 'loopback',
		defaultModel: 'local',
		extensions: [join(repo, 'extensions/remote-control.ts'), join(import.meta.dirname, 'probe.ts')]
	}));
	writeFileSync(join(dir, 'models.json'), JSON.stringify({
		providers: {
			loopback: { baseUrl: hub.url + '/v1', api: 'openai-completions', apiKey: 'test', models: [{ id: 'local' }] }
		}
	}));
	const processGone = async p => { assert.ok(Number.isInteger(p) && p > 1); await until(() => !existsSync(`/proc/${p}`), 'owned child has exited'); };
	const probe = () => existsSync(join(dir, 'probe')) ? readFileSync(join(dir, 'probe'), 'utf8') : '';
	const pids = () => [...probe().matchAll(/^started (\d+)$/gm)].map(m => +m[1]);
	let daemon = launch();
	try {
		let d = await hub.peer('/daemon');
		const f = d.auth.folders[0].id;
		assert.equal(d.auth.role, 'daemon');
		assert.equal(d.auth.capacity, 1);
		assert.deepEqual(d.auth.hosted, []);
		assert.equal(d.auth.folders[0].path, '~/project');
		assert.match(d.auth.host.piVersion, /^\d+\.\d+\./);
		assert.equal(d.auth.host.platform, 'linux');
		await refusesStartup(new RegExp(`pid ${daemon.p.pid}`));
		// Only the 10-byte length header is sent. The socket must close without waiting for (or allocating) the body.
		const header = Buffer.alloc(10);
		header[0] = 0x81;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(256 * 1024 + 1), 2);
		d.s.write(header);
		await until(() => d.closeCode === 4400, 'oversized frame closed with 4400');
		d = await hub.peer('/daemon');
		const reloadMark = d.frames.length;
		saveDaemonConfig(dir, { ...cfg, capacity: 2 });
		await until(() => d.frames.slice(reloadMark).some(fr => fr.t === 'state' && fr.capacity === 2), 'unsolicited config state');
		saveDaemonConfig(dir, cfg);
		for (const bad of [{ t: 'start', folder: f, env: {} }, { t: 'start', folder: folder }, { t: 'start', folder: f, resume: 'foreign' }, { t: 'stop', sessionId: 'foreign' }]) assert.equal((await d.cmd(bad)).ok, false);
		assert.equal(probe(), '');
		const [started, full] = await Promise.all([d.cmd({ t: 'start', folder: f }), d.cmd({ t: 'start', folder: f })]);
		assert.equal(started.ok, true, started.error);
		assert.match(full.error, /capacity/);
		const id = started.data.sessionId;
		let agent = await hub.peer('/agent', id);
		assert.equal(agent.auth.deviceId, d.auth.deviceId);
		assert.equal(agent.auth.session.cwd, folder);
		assert.deepEqual((await d.cmd({ t: 'sessions', folder: f })).data.sessions, []);
		assert.match((await d.cmd({ t: 'start', folder: f, resume: id })).error, /already hosted/);
		assert.ok(agent.auth.session.caps.includes('dialogs'));
		assert.equal((await agent.cmd({ t: 'prompt', text: '/hosted-dialogs' })).ok, true);
		for (const [method, answer] of [['confirm', { confirmed: true }], ['select', { value: 'no' }],
			['input', { value: '' }], ['editor', { value: 'line one\nline two' }]]) {
			const { dialog } = await until(() => agent.frames.find(fr => fr.t === 'state' && fr.dialog?.method === method), `hosted ${method}`);
			assert.equal((await agent.cmd({ t: 'dialog_answer', id: dialog.id, ...answer })).ok, true);
			assert.equal((await agent.cmd({ t: 'dialog_answer', id: dialog.id, ...answer })).error, 'gone');
		}
		await until(() => probe().includes(`dialog answers ${JSON.stringify([true, 'no', '', 'line one\nline two'])}`), 'all four dialog results');
		assert.ok(!agent.frames.some(fr => fr.item?.title === 'A dialog was cancelled'));
		assert.equal(hub.turns(), 0);
		assert.equal((await agent.cmd({ t: 'prompt', text: 'hosted-private-prompt' })).ok, true);
		await until(() => agent.frames.find(fr => ['add', 'set'].includes(fr.t) && JSON.stringify(fr).includes('hosted-answer')), 'assistant response');
		assert.equal(hub.turns(), 1);
		assert.equal((await agent.cmd({ t: 'rename', name: 'private-test-name' })).ok, true);
		const firstPid = pids()[0];
		assert.ok(firstPid > 1);
		assert.ok(probe().includes('argv ["--mode","rpc"]'));
		const vars = readFileSync(`/proc/${firstPid}/environ`, 'utf8').split('\0');
		for (const v of ['PI_RC=1', 'PI_RC_HOSTED=1', `PI_SUBAGENTS_TEMP_ROOT=${subroot}`, `PI_CODING_AGENT_DIR=${dir}`]) assert.ok(vars.includes(v));
		assert.ok(!vars.some(v => v.startsWith('PI_SUBAGENT_')));
		const port = hub.port;
		await hub.stop();
		hub = await startHub(port);
		d = await hub.peer('/daemon');
		agent = await hub.peer('/agent', id);
		assert.equal(d.auth.hosted[0].sessionId, id);
		assert.deepEqual(pids(), [firstPid]);
		assert.equal((await d.cmd({ t: 'stop', sessionId: id })).ok, true);
		await processGone(firstPid);
		const listed = (await d.cmd({ t: 'sessions', folder: f })).data.sessions;
		assert.equal(listed[0].sessionId, id);
		assert.equal(listed[0].name, 'private-test-name');
		assert.equal(listed[0].file, undefined);
		assert.equal(statSync(join(dir, SESSION_RECORD)).mode & 0o777, 0o600);
		// Restart the daemon before resuming: ownership comes from disk, not its old process map.
		await daemon.stop();
		assert.doesNotMatch(daemon.log(), /secret-local-only|hosted-private-prompt|hosted-answer|private-test-name/);
		assert.equal(existsSync(join(dir, 'remote-daemon.lock')), false);
		daemon = launch();
		d = await hub.peer('/daemon');
		assert.deepEqual((await d.cmd({ t: 'start', folder: f, resume: id })).data, { sessionId: id });
		agent = await hub.peer('/agent', id);
		const file = JSON.parse(readFileSync(join(dir, SESSION_RECORD), 'utf8')).sessions.find(r => r.sessionId === id).file;
		assert.ok(probe().includes('argv ' + JSON.stringify(['--mode', 'rpc', '--session', file])));
		await until(() => agent.frames.some(fr => fr.t === 'snapshot' && JSON.stringify(fr).includes('hosted-answer')), 'resumed transcript');
		assert.equal((await agent.cmd({ t: 'prompt', text: '/hosted-exit' })).ok, true);
		await processGone(pids()[1]);
		await until(() => d.frames.filter(fr => fr.t === 'state').at(-1)?.hosted.length === 0, 'self exit state');
		saveDaemonConfig(dir, { ...cfg, folders: [] });
		assert.match((await d.cmd({ t: 'start', folder: f })).error, /unknown folder/);
		saveDaemonConfig(dir, cfg);
		const last = await d.cmd({ t: 'start', folder: f });
		assert.equal(last.ok, true);
		await hub.peer('/agent', last.data.sessionId);
		await daemon.stop();
		await processGone(pids()[2]);
		assert.equal(existsSync(join(dir, 'remote-daemon.lock')), false);
		assert.doesNotMatch(daemon.log(), /secret-local-only|hosted-private-prompt|hosted-answer|private-test-name/);
		assert.equal(statSync(join(dir, DAEMON_CONFIG)).mode & 0o777, 0o600);

		// Shorten only the injected idle duration. Use the real extension's ready/viewers → RPC footer path.
		daemon = launch(true); d = await hub.peer('/daemon');
		const watched = await d.cmd({ t:'start', folder:f }); assert.ok(watched.ok);
		agent = await hub.peer('/agent', watched.data.sessionId);
		await processGone(pids()[3]); // The tab remains subscribed with one viewer.
		await until(() => d.frames.filter(fr => fr.t === 'state').at(-1)?.hosted.length === 0, 'idle stop state');
		await daemon.stop('SIGINT'); assert.deepEqual(await daemon.exit,[0,null]);
	} finally {
		await daemon.stop();
		for (const p of pids()) await processGone(p);
	}
});

test('installed unit ExecStart/env connect to loopback and host a real pi session; service exit reaps it and clears live status', async t => {
	const s = sandbox(t, { realPi: findPi({ PATH: process.env.PATH }) });
	const hub = await startHub(); t.after(() => hub.stop());
	s.pair(hub.url);
	writeFileSync(join(s.dir, 'settings.json'), JSON.stringify({
		extensions: [join(repo, 'extensions/remote-control.ts'), join(import.meta.dirname, 'probe.ts')],
		defaultProvider: 'loopback', defaultModel: 'local'
	}));
	writeFileSync(join(s.dir, 'models.json'), JSON.stringify({ providers: {
		loopback: { baseUrl: hub.url + '/v1', api: 'openai-completions', apiKey: 'test', models: [{ id: 'local' }] }
	} }));
	s.run(['install', '--yes', s.folder]);
	const unit = readFileSync(s.unit, 'utf8');
	const [exe, ...args] = unit.match(/^ExecStart=(.+)$/m)[1].replace('%h', s.root).split(' ');
	// No interactive PATH or pi environment. Only the user manager's HOME, a test temp root,
	// and the actual rendered unit directives determine which launcher/node, config and pi are used.
	const env = { HOME: s.root, TMPDIR: s.root, PI_OFFLINE: '1', NODE_OPTIONS: noManagedCleanup, PI_SUBAGENTS_TEMP_ROOT: s.sub };
	for (const [, key, value] of unit.matchAll(/^Environment="([^=]+)=(.*)"$/gm)) env[key] = value;
	assert.equal(env.PI_CODING_AGENT_DIR, s.dir);
	const p = spawn(exe, args, { env, cwd: s.root, stdio: ['ignore', 'ignore', 'pipe'] });
	const exit = once(p, 'exit');
	let log = '', pid;
	p.stderr.on('data', b => { log = (log + b).slice(-8192); });
	try {
		const d = await hub.peer('/daemon');
		const extra = join(s.root, 'another-project'); mkdirSync(extra);
		s.run(['folders', 'add', extra]);
		await until(() => d.frames.some(f => f.t === 'state' && f.folders.some(folder => folder.path === '~/another-project')), 'unit picked up folders add without restart');
		const start = await d.cmd({ t: 'start', folder: d.auth.folders[0].id });
		assert.ok(start.ok, start.error);
		await hub.peer('/agent', start.data.sessionId);
		pid = Number(readFileSync(join(s.dir, 'probe'), 'utf8').match(/^started (\d+)$/m)[1]);
		assert.ok(pid > 1);
		// This process, rather than the fake manager's fixture PID, is running ExecStart.
		const manager = join(s.root, 'manager.json');
		writeFileSync(manager, JSON.stringify({ ...JSON.parse(readFileSync(manager)), pid: p.pid }));
		const status = s.run(['status']);
		assert.ok(status.includes(`Hosted sessions: ${start.data.sessionId}`));
		assert.match(status, /Hub connection: connected/);
		assert.match(status, /running 0.19.0, installed 0.19.0/);
	} finally {
		if (p.exitCode === null && !p.signalCode) p.kill('SIGTERM');
		assert.deepEqual(await exit, [0, null], log);
		if (pid) await until(() => !existsSync(`/proc/${pid}`), 'unit child gone');
		assert.ok(!existsSync(join(s.dir, STATUS_FILE)) && !existsSync(join(s.dir, 'remote-daemon.lock')));
	}
});
