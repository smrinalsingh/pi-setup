import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { saveConfig } from '../../lib/remote-control/config.ts';

const repo = resolve(import.meta.dirname, '../..');
export const show = 'systemctl --user show pi-rc.service --all -p LoadState -p ActiveState -p UnitFileState -p FragmentPath -p DropInPaths -p MainPID';
export const envRead = 'busctl --user --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager Environment';
export function sandbox(t, { realPi } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'pi-rc-service-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, 'agent'), sub = join(root, 'subagents'), folder = join(root, 'project'), bin = join(root, 'bin'), local = join(root, '.local/bin');
	for (const p of [dir, sub, folder, bin, local]) mkdirSync(p, { recursive: true });
	const env = {
		HOME: root, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: root, XDG_CONFIG_HOME: join(root, 'config'), XDG_RUNTIME_DIR: root,
		XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'),
		PI_CODING_AGENT_DIR: dir, PI_SUBAGENTS_TEMP_ROOT: sub, PI_OFFLINE: '1'
	};
	symlinkSync(process.execPath, join(bin, 'node'));
	if (realPi) {
		// The managed pi launcher sets this again. Prevent package cleanup even for the
		// installer's --version probe, which (correctly) doesn't inherit shell options.
		symlinkSync(realPi, join(bin, 'real-pi'));
		writeFileSync(join(bin, 'pi'), `#!/bin/sh\nexport NODE_OPTIONS='--import=data:text/javascript,delete%20process.env.PI_MANAGED_INSTALL_ROOT' PI_OFFLINE=1 PI_SUBAGENTS_TEMP_ROOT="$HOME/subagents"\nexec "$HOME/bin/real-pi" "$@"\n`, { mode: 0o700 });
	} else writeFileSync(join(bin, 'pi'), '#!/bin/sh\n[ "$1" = --version ] || exit 1\necho test-pi\n', { mode: 0o700 });
	const launcher = join(local, 'pi-rc');
	symlinkSync(join(repo, 'bin/pi-rc'), launcher);
	writeFileSync(join(root, '.pi-rc-service-sandbox'), String(process.pid), { flag: 'wx', mode: 0o600 });
	const calls = join(root, 'calls');
	for (const cmd of ['systemctl', 'loginctl', 'journalctl', 'busctl']) {
		writeFileSync(join(bin, cmd), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, 'fake-manager.mjs')}' ${cmd} "$@"\n`, { mode: 0o700 });
	}
	const unit = join(env.XDG_CONFIG_HOME, 'systemd/user/pi-rc.service');
	const config = join(dir, 'remote-daemon.json');
	const pair = (url = 'http://127.0.0.1:1', hubPin) => saveConfig(join(dir, 'remote-control.json'), { version: 1, autoEnable: false, hubUrl: url, hubPin, deviceId: 'd_local', token: 'secret-local-only' });
	function run(args, { input = '', ok = true } = {}) {
		const r = spawnSync(launcher, args, { cwd: root, env, input, encoding: 'utf8', timeout: 22000 });
		if (r.error) throw r.error;
		assert.equal(r.status === 0, ok, `${args}: status=${r.status}; ${r.stdout} ${r.stderr}`);
		return r.stdout + r.stderr;
	}
	return {
		root, dir, sub, folder, local, bin, env, unit, config, launcher, run, pair,
		log: () => existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : [],
		clear: () => rmSync(calls, { force: true }),
		fail: action => writeFileSync(join(root, 'fail-once'), action)
	};
}
