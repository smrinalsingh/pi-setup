import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

test('select_pi_rc_node probes managed then PATH; clearly refuses when neither can run TypeScript', t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-rc-node-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const managedDir = join(root, 'data/pi-node/current/bin'),
		pathDir = join(root, 'path');
	for (const p of [managedDir, pathDir]) mkdirSync(p, { recursive: true });
	const managed = join(managedDir, 'node'),
		fallback = join(pathDir, 'node');
	const script = resolve(import.meta.dirname, '../../lib/remote-daemon/node.sh');
	const probe = () => spawnSync('/bin/sh', ['-c', '. "$1"; select_pi_rc_node', 'sh', script], { env: { HOME: root, TMPDIR: root, PATH: pathDir, XDG_DATA_HOME: join(root, 'data') }, encoding: 'utf8' });
	const bad = p => writeFileSync(p, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
	symlinkSync(process.execPath, managed);
	bad(fallback);
	assert.equal(probe().stdout.trim(), managed);
	rmSync(managed);
	bad(managed);
	rmSync(fallback);
	symlinkSync(process.execPath, fallback);
	assert.equal(probe().stdout.trim(), fallback);
	rmSync(fallback);
	bad(fallback);
	const result = probe();
	assert.equal(result.status, 78);
	for (const tool of ['dirname', 'readlink']) symlinkSync('/usr/bin/' + tool, join(pathDir, tool));
	const launcher = spawnSync(resolve(import.meta.dirname, '../../bin/pi-rc'), ['serve'], { env: { HOME: root, TMPDIR: root, PATH: pathDir, PI_CODING_AGENT_DIR: join(root, 'agent'), PI_SUBAGENTS_TEMP_ROOT: join(root, 'subagents') } });
	assert.equal(launcher.status, 78);
	assert.equal(result.stdout, '');
	for (const s of [managed, fallback, 'distro build without type stripping', 'standard Node 22.19']) assert.ok(result.stderr.includes(s));
	assert.equal(result.stderr.trim().split('\n').length, 1);
});
