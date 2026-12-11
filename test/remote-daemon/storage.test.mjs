import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireInstance, checkSessionFile, findPi, DAEMON_CONFIG, loadDaemonConfig, loadSessions, saveDaemonConfig, saveSessions, SESSION_RECORD, withFolder } from '../../lib/remote-daemon/storage.mjs';
import { folderFor } from '../../lib/remote-daemon/policy.mjs';
function temp(t) {
	const dir = mkdtempSync(join(tmpdir(), 'pi-rc-files-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
test('withFolder pins the verified directory across a path swap, rejects missing/file/../redirected paths', t => {
	const root = temp(t),
		a = join(root, 'a'),
		b = join(root, 'b'),
		old = join(root, 'old');
	mkdirSync(a);
	mkdirSync(b);
	withFolder(a, cwd => {
		assert.equal(realpathSync(cwd), a);
		renameSync(a, old);
		symlinkSync(b, a);
		assert.equal(realpathSync(cwd), old);
	});
	assert.throws(() => withFolder(a, assert.fail), /folder/);
	rmSync(a);
	assert.throws(() => withFolder(a, assert.fail), /folder/);
	writeFileSync(a, 'file');
	assert.throws(() => withFolder(a, assert.fail), /folder/);
	assert.throws(() => withFolder(b + '/../b', assert.fail), /resolves/);
	mkdirSync(join(b, 'child'));
	symlinkSync(b, join(root, 'alias'));
	assert.throws(() => withFolder(join(root, 'alias', 'child'), assert.fail), /resolves/);
});

test('checkSessionFile rejects missing, wrong type, replaced/foreign header, other cwd, symlinks and oversized header', t => {
	const root = temp(t),
		file = join(root, 'session.jsonl'),
		r = { sessionId: 'owned', file };
	const header = { type: 'session', id: 'owned', cwd: root };
	assert.throws(() => checkSessionFile(r, root), /no longer exists/);
	mkdirSync(file);
	assert.throws(() => checkSessionFile(r, root));
	rmSync(file, { recursive: true });
	for (const data of [JSON.stringify({ ...header, type: 'message' }), JSON.stringify({ ...header, id: 'foreign' }), JSON.stringify({ ...header, cwd: '/other' }), 'invalid', ' '.repeat(1024 * 1024) + JSON.stringify(header)]) {
		writeFileSync(file, data + '\n');
		assert.throws(() => checkSessionFile(r, root), /does not match/);
	}

	writeFileSync(file, JSON.stringify(header) + '\nsecret transcript need not parse');
	assert.doesNotThrow(() => checkSessionFile(r, root));
	const moved = file + '.other';
	renameSync(file, moved);
	symlinkSync(moved, file);
	assert.throws(() => checkSessionFile(r, root));
});

test('private config and record round-trip, permission and corrupt-record refusals', t => {
	const dir = temp(t),
		config = { version: 1, capacity: 4, idleCloseMinutes: 10, folders: [dir] },
		r = {
			sessionId: 's1',
			folder: folderFor(dir).id,
			file: join(dir, 's.jsonl'),
			name: null,
			startedAt: 0,
			lastUsedAt: 1
		};
	assert.deepEqual(loadSessions(dir), []);
	saveDaemonConfig(dir, config);
	assert.deepEqual(loadDaemonConfig(dir), config);
	saveSessions(dir, [r]);
	assert.deepEqual(loadSessions(dir), [r]);
	for (const name of [DAEMON_CONFIG, SESSION_RECORD]) {
		const p = join(dir, name);
		assert.equal(statSync(p).mode & 0o777, 0o600);
		chmodSync(p, 0o644);
	}
	assert.throws(() => loadDaemonConfig(dir), /private/);
	assert.throws(() => loadSessions(dir), /private/);
	for (const bad of ['{}', 'null', '{', '[]', JSON.stringify({ version: 1, sessions: [{}, r] }), JSON.stringify({ version: 1, sessions: [r, r] })]) {
		const p = join(dir, SESSION_RECORD);
		writeFileSync(p, bad);
		chmodSync(p, 0o600);
		assert.throws(() => loadSessions(dir));
	}
});

test('instance lock: no signal or trust in a stale PID; a live lock cannot be stolen and is unlinked on release', t => {
	const dir = temp(t),
		file = join(dir, 'remote-daemon.lock');
	writeFileSync(file, String(process.pid), { mode: 0o600 });
	const release = acquireInstance(dir);
	try {
		assert.equal(Number(readFileSync(file)), process.pid);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.throws(() => acquireInstance(dir), new RegExp(`pid ${process.pid}`));
	} finally {
		release();
	}
	assert.equal(existsSync(file), false);
	acquireInstance(dir)();
});

test('findPi retains the stable launcher symlink; neither relative PATH nor a managed release is a launcher', t => {
	const root = temp(t), install = join(root, 'install'), bin = join(root, 'bin');
	const release = join(install, 'releases/example/node_modules/.bin');
	mkdirSync(release, { recursive:true }); mkdirSync(bin);
	writeFileSync(join(release,'pi'), '', { mode:0o700 });
	const PATH = `.:relative:${release}`;
	assert.throws(() => findPi({ PATH }), /launcher not found/);
	symlinkSync(join(release,'pi'), join(bin,'pi'));
	assert.equal(findPi({ PATH, PI_MANAGED_INSTALL_ROOT:install }), join(bin,'pi'));
	assert.equal(findPi({ PATH:`${PATH}:${bin}` }), join(bin,'pi'));
});
