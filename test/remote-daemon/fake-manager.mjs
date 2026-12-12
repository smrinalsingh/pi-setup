// Executed only by the fakes in a service-sandbox. Never delegates to the real system tools.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
const [cmd, ...args] = process.argv.slice(2);
// Bare `node --test` can discover helper modules as tests. Never write without the fixture's private home.
if (!cmd) process.exit(0);
const home = process.env.HOME, p = name => join(home, name);
if (!['systemctl', 'loginctl', 'journalctl', 'busctl'].includes(cmd) || process.env.PI_CODING_AGENT_DIR !== p('agent') ||
	process.env.XDG_CONFIG_HOME !== p('config') || process.env.XDG_DATA_HOME !== p('data') ||
	process.env.PI_SUBAGENTS_TEMP_ROOT !== p('subagents') || !existsSync(p('.pi-rc-service-sandbox'))) throw Error('fake manager outside test sandbox');
const unit = join(process.env.XDG_CONFIG_HOME, 'systemd/user/pi-rc.service');
appendFileSync(p('calls'), [cmd, ...args].join(' ') + '\n');
const reject = (text, code = 1) => { console.error(text); process.exit(code); };
if (cmd === 'busctl') {
	if (args.join(' ') !== '--user --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager Environment') reject('unexpected manager environment query');
	console.log(JSON.stringify({ type: 'as', data: [`HOME=${home}`, `PI_SUBAGENTS_TEMP_ROOT=${p('subagents')}`, 'PI_MANAGED_INSTALL_ROOT=must-be-unset', 'FROM_MANAGER=words = more', 'PATH=/wrong', 'XDG_DATA_HOME=/wrong', 'PI_CODING_AGENT_DIR=/wrong'] }));
	process.exit(0);
}
if (cmd === 'systemctl' && args.shift() !== '--user') reject('expected --user');
if (cmd === 'loginctl' && args.includes('enable-linger') && args.shift() !== '--no-ask-password') reject('expected --no-ask-password');
const [verb, target] = args;
const failures = existsSync(p('fail-once')) ? readFileSync(p('fail-once'), 'utf8').split(',') : [];
if (failures[0] === verb) {
	if (failures.length === 1) rmSync(p('fail-once'));
	else writeFileSync(p('fail-once'), failures.slice(1).join(','));
	reject(`simulated refusal: ${verb}`);
}
if (cmd === 'systemctl' && existsSync(p('offline'))) reject('Failed to connect to user scope bus');
const state = existsSync(p('manager.json')) ? JSON.parse(readFileSync(p('manager.json'))) : { loaded: false, active: false, enabled: false, linger: false };
const statusFile = join(process.env.PI_CODING_AGENT_DIR, 'remote-daemon-status.json');
// The fixture process stands in for the service's persistent identity. No fake
// manager action, including stop/restart, ever signals that PID.
const fixture = name => existsSync(p(name)) && readFileSync(p(name), 'utf8');
function reload() {
	state.fragment = existsSync(p('unit-not-visible')) ? '' : fixture('fragment-on-reload') || (existsSync(unit) && unit) || '';
	state.dropIns = fixture('drop-ins-on-reload') || '';
	state.loaded = Boolean(state.fragment);
}
function publishReady() {
	state.pid = Number(fixture('.pi-rc-service-sandbox'));
	const stat = readFileSync(`/proc/${state.pid}/stat`, 'utf8');
	const startTick = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
	const identity = `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${startTick}`;
	// The fake's stop does not delete arbitrary stale bookkeeping injected by the uninstall tests.
	writeFileSync(statusFile, JSON.stringify({ pid: state.pid, identity, version: '0.21.0', hub: fixture('hub-state') || 'connected', hosted: [] }), { mode: 0o600 });
	chmodSync(statusFile, 0o600);
}
if (cmd === 'loginctl') {
	if (verb === 'enable-linger') state.linger = true;
	else if (verb === 'show-user') console.log(state.linger ? 'yes' : 'no');
	else reject(`unexpected loginctl ${verb}`);
} else if (cmd === 'systemctl') {
	if (verb !== 'daemon-reload' && target !== 'pi-rc.service') reject('wrong unit');
	switch (verb) {
		case 'show':
			// Deterministically fill the destination between preflight and atomic rename,
			// including when tests run as root (where chmod would not cause a refusal).
			if (existsSync(p('block-write'))) {
				const leaf = readFileSync(p('block-write'), 'utf8') === 'config' ? join(process.env.PI_CODING_AGENT_DIR, 'remote-daemon.json') : unit;
				mkdirSync(leaf, { recursive: true }); rmSync(p('block-write'));
			}
			if (state.active && existsSync(p('accept-hub-after-first-show'))) {
				if (existsSync(p('seen-connecting'))) { writeFileSync(p('hub-state'), 'connected'); publishReady(); }
				else writeFileSync(p('seen-connecting'), '');
			}
			const props = { LoadState: state.loaded ? 'loaded' : 'not-found', ActiveState: state.active ? 'active' : 'inactive', UnitFileState: !state.loaded ? '' : state.enabled ? 'enabled' : 'disabled', FragmentPath: state.fragment || '', DropInPaths: state.dropIns || '', MainPID: state.active ? state.pid : 0 };
			for (const [key, value] of Object.entries(props)) if (args.includes(key) && (value !== '' || args.includes('--all'))) console.log(`${key}=${value}`);
			process.exit(state.loaded ? 0 : 4);
		case 'daemon-reload': reload(); break;
		case 'enable': case 'disable':
			if (!existsSync(unit)) reject('unit file does not exist');
			state.enabled = verb === 'enable'; reload();
			if (verb === 'enable' && fixture('drop-ins-on-enable')) state.dropIns = fixture('drop-ins-on-enable');
			break;
		case 'start': case 'stop': case 'restart':
			if (!state.loaded) reject('unit not loaded');
			state.active = verb !== 'stop' && !existsSync(p('fail-immediately'));
			if (state.active) publishReady();
			break;
		default: reject(`unexpected systemctl ${verb}`);
	}
} else reject(`unexpected tool ${cmd}`);
if (!['show', 'show-user'].includes(verb)) writeFileSync(p('manager.json'), JSON.stringify(state));

// Let a test signal its own installer at a known mutation, not an arbitrary PID.
if (fixture('pause-at') === verb) {
	writeFileSync(p('paused'), verb);
	const deadline = Date.now() + 5000;
	while (existsSync(p('pause-at')) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
