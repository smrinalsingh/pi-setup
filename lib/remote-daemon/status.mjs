import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessionIdOK } from './policy.mjs';
import { readPrivate, writePrivate } from './storage.mjs';

export const STATUS_FILE = 'remote-daemon-status.json';
export const installedVersion = () => JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

// A crash can leave a status file behind. PID alone doesn't identify a process across reuse or reboot.
function incarnation(pid) {
	const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
	const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
	return fields[0] !== 'Z' && `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${fields[19]}`;
}

export function statusWriter(dir, version) {
	const identity = incarnation(process.pid);
	return (hub, hosted) => writePrivate(join(dir, STATUS_FILE), JSON.stringify({ pid: process.pid, identity, version, hub, hosted: hosted.map(h => h.sessionId) }) + '\n');
}

export function runningStatus(dir) {
	try {
		const s = readPrivate(join(dir, STATUS_FILE), 8192);
		if (typeof s.version === 'string' && s.version.length <= 64 && Number.isSafeInteger(s.pid) && s.pid > 0 && typeof s.identity === 'string' && s.identity === incarnation(s.pid) &&
			/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.+-]+)?$/.test(s.version) &&
			['connecting', 'connected', 'retrying', 'revoked', 'unsupported', 'unauthorized', 'replaced', 'detached'].includes(s.hub) &&
			Array.isArray(s.hosted) && s.hosted.length <= 16 && s.hosted.every(sessionIdOK)) return s;
	} catch { /* absent, stale, or unreadable */ }
}

export function versionLine(running, installed) {
	return `Daemon version: running ${running || 'unknown'}, installed ${installed}` +
		(running && running !== installed ? ' — run pi-rc restart to load the installed version.' : '');
}

export function staleDaemonWarning(dir) {
	const status = runningStatus(dir);
	if (status) {
		try {
			const installed = installedVersion();
			if (installed !== status.version) return versionLine(status.version, installed);
		} catch { /* package checkout being replaced; don't interrupt /rc status or session_start */ }
	}
}

// Do not silently downgrade a running daemon. Build metadata doesn't establish precedence.
export function olderVersion(running, installed) {
	const parts = v => v.split('+')[0].match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/)?.slice(1);
	const a = parts(running), b = parts(installed);
	if (!a || !b) return false;
	for (let i = 0; i < 3; i++) if (BigInt(a[i]) !== BigInt(b[i])) return BigInt(a[i]) < BigInt(b[i]);
	if (!a[3] || !b[3]) return !!a[3] && !b[3];
	const left = a[3].split('.'), right = b[3].split('.');
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		if (left[i] === right[i]) continue;
		const x = /^\d+$/.test(left[i]), y = /^\d+$/.test(right[i]);
		return x && y ? BigInt(left[i]) < BigInt(right[i]) : x !== y ? x : left[i] < right[i];
	}
	return left.length < right.length;
}
