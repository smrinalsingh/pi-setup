import { constants as C, accessSync, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { only, parseDaemonConfig, recordOK, refuse } from './policy.mjs';

export const DAEMON_CONFIG = 'remote-daemon.json';
export const SESSION_RECORD = 'remote-daemon-sessions.json';

export function agentDirectory(env = process.env, home = homedir()) {
	const p = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
	return resolve(p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);
}

// Read through a held regular-file descriptor. Never follow a leaf symlink or block on a FIFO.
export function readPrivate(file, limit) {
	const fd = openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
	try {
		const s = fstatSync(fd);
		if (!s.isFile() || (s.mode & 0o777) !== 0o600 || s.uid !== process.getuid() || s.size > limit) refuse('expected a private 0600 regular file');
		const buf = Buffer.alloc(s.size);
		let n = 0;
		while (n < buf.length) {
			const read = readSync(fd, buf, n, buf.length - n);
			if (!read) break;
			n += read;
		}
		return JSON.parse(buf.toString('utf8', 0, n));
	} finally {
		closeSync(fd);
	}
}

export function writePrivate(file, data) {
	const temp = join(dirname(file), `.pi-rc-${randomUUID()}.tmp`);
	const fd = openSync(temp, 'wx', 0o600);
	try {
		try {
			fchmodSync(fd, 0o600);
			writeFileSync(fd, data);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temp, file);
	} finally {
		try {
			unlinkSync(temp);
		} catch (e) {
			if (e.code !== 'ENOENT') throw e;
		}
	}
}

export function loadDaemonConfig(dir) {
	let value;
	try {
		value = readPrivate(join(dir, DAEMON_CONFIG), 256 * 1024);
	} catch {
		refuse('remote-daemon.json is missing, invalid, or not private (0600)');
	}
	return parseDaemonConfig(value);
}

export function saveDaemonConfig(dir, config) {
	writePrivate(join(dir, DAEMON_CONFIG), JSON.stringify(parseDaemonConfig(config), null, 2) + '\n');
}

export function loadSessions(dir) {
	try {
		const v = readPrivate(join(dir, SESSION_RECORD), 2 * 1024 * 1024);
		if (only(v, ['version', 'sessions']) && v.version === 1 && Array.isArray(v.sessions) && v.sessions.length <= 200 && v.sessions.every(recordOK) && new Set(v.sessions.map(r => r.sessionId)).size === v.sessions.length) return v.sessions;
	} catch (e) {
		if (e.code === 'ENOENT') return [];
	}

	refuse('cannot read private daemon session record');
}

export function saveSessions(dir, records) {
	writePrivate(join(dir, SESSION_RECORD), JSON.stringify({ version: 1, sessions: records }) + '\n');
}

// flock operates on this open description, not on the mutable PID file. The kernel releases it on crash.
// Lock the directory itself so unlinking the clean-exit PID file cannot introduce an inode race.
function lockDirectory(dir) {
	const fd = openSync(dir, C.O_RDONLY | C.O_DIRECTORY);
	const file = join(dir, 'remote-daemon.lock');
	try {
		const lock = spawnSync('/usr/bin/flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
		if (lock.status === 1) {
			let pid;
			try {
				pid = readPrivate(file, 32);
			} catch {}
			refuse(`pi-rc already running${Number.isSafeInteger(pid) && pid > 0 ? ` (pid ${pid})` : ''}`);
		}
		if (lock.status !== 0) refuse('cannot acquire pi-rc instance lock');
		return () => closeSync(fd);
	} catch (e) {
		closeSync(fd);
		throw e;
	}
}

export function whileDaemonStopped(dir, action) {
	const unlock = lockDirectory(dir);
	try { return action(); } finally { unlock(); }
}

export function acquireInstance(dir) {
	const unlock = lockDirectory(dir);
	const file = join(dir, 'remote-daemon.lock');
	try { writePrivate(file, `${process.pid}\n`); } catch (e) { unlock(); throw e; }
	return () => {
		try { unlinkSync(file); } finally { unlock(); }
	};
}

export function findPi(env = process.env) {
	// Resolve before changing cwd. Keep the stable launcher (and its update logic), not its release binary.
	const dirs = (env.PATH || '').split(':').filter(isAbsolute);
	if (env.PI_MANAGED_INSTALL_ROOT && isAbsolute(env.PI_MANAGED_INSTALL_ROOT)) {
		dirs.unshift(join(dirname(env.PI_MANAGED_INSTALL_ROOT), 'bin'));
	}
	for (const dir of dirs) {
		if (/\/install\/releases\/[^/]+\//.test(dir)) continue;
		const pi = join(dir, 'pi');
		try {
			accessSync(pi, C.X_OK);
			if (statSync(pi).isFile()) return pi;
		} catch {}
	}

	refuse('pi launcher not found on PATH');
}

export function withFolder(path, action) {
	let fd;
	try {
		try {
			fd = openSync(path, C.O_DIRECTORY | C.O_RDONLY | C.O_NOFOLLOW);
		} catch {
			refuse('folder missing, moved, or not a directory');
		}
		const pinned = `/proc/self/fd/${fd}`;
		if (realpathSync.native(pinned) !== path) refuse('folder no longer resolves to configured path');
		// chdir through the held descriptor, not a second lookup of the mutable configured path.
		return action(pinned);
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

// Cheap picker check. Resume still verifies the opened file and its header.
export function sessionFileExists(file) {
	try { return lstatSync(file).isFile(); } catch { return false; }
}

export function checkSessionFile(record, folderPath) {
	let fd;
	try {
		fd = openSync(record.file, C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW);
		if (!fstatSync(fd).isFile() || realpathSync.native(`/proc/self/fd/${fd}`) !== record.file) refuse('invalid session file');
		// --session uses the cwd from the file. A replaced file must not redirect a launch to another project.
		const parts = [];
		let bytes = 0;
		while (bytes < 1024 * 1024) {
			const block = Buffer.allocUnsafe(4096);
			const n = readSync(fd, block, 0, block.length);
			if (!n) break;
			const line = block.subarray(0, n);
			const end = line.indexOf(10);
			parts.push(end < 0 ? line : line.subarray(0, end));
			bytes += n;
			if (end >= 0) {
				const h = JSON.parse(Buffer.concat(parts).toString('utf8'));
				if (h.type === 'session' && h.id === record.sessionId && h.cwd === folderPath) return;
				break;
			}
		}
	} catch (e) {
		if (e.code === 'ENOENT') refuse('session file no longer exists');
	} finally {
		if (fd !== undefined) closeSync(fd);
	}

	refuse('session file does not match the recorded session and folder');
}
