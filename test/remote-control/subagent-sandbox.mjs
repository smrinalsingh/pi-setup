// The live suite runs on Linux. Pin each process identity *before* checking its
// fresh sandbox marker: a PID reused at any point can never receive the signal.
// Python exposes pidfd_send_signal; Node's process.kill accepts only a reusable PID.
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

// Unlike the run directory, this capability is not recorded in any status file.
const marker = randomUUID();
export const sandboxProcessEnv = { RC_E2E_PROCESS_MARKER: marker };

/** Probe the exact kernel/Python primitives before launching anything that can outlive pi. */
export function sandboxSignalUnavailable(platform = process.platform, probe = () => spawnSync('python3', ['-c',
	'import os, signal; fd = os.pidfd_open(os.getpid()); signal.pidfd_send_signal(fd, 0); os.close(fd)',
], { stdio: 'ignore', timeout: 3000 }).status === 0) {
	if (platform !== 'linux') return 'detached runner cleanup requires Linux /proc and pidfds';
	if (!probe()) return 'detached runner cleanup requires python3 with os.pidfd_open and signal.pidfd_send_signal and a pidfd-capable kernel';
}

const signalVerified = `
import os, signal, sys
pid, root, sig, marker = int(sys.argv[1]), *sys.argv[2:]
try:
    fd = os.pidfd_open(pid)
    with open('/proc/%d/environ' % pid, 'rb') as f:
        env = f.read().split(b'\\0')
        if os.fsencode('PI_SUBAGENTS_TEMP_ROOT=' + root) in env and os.fsencode('RC_E2E_PROCESS_MARKER=' + marker) in env:
            signal.pidfd_send_signal(fd, getattr(signal, sig))
            print('sent')
except (ProcessLookupError, FileNotFoundError, PermissionError):
    pass
`;
function belongs(pid, root) {
	if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || !root) return false;
	try {
		const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
		return env.includes(`PI_SUBAGENTS_TEMP_ROOT=${root}`) && env.includes(`RC_E2E_PROCESS_MARKER=${marker}`);
	}
	catch { return false; }
}
function signalIfOwned(pid, root, sig) {
	return belongs(pid, root) && execFileSync('python3', ['-c', signalVerified, String(pid), root, sig, marker], { encoding: 'utf8' }).trim() === 'sent';
}
export function signalSandboxRunner(pid, root, sig) {
	const owned = new Set();
	function collect(p) {
		if (owned.has(p) || !belongs(p, root)) return;
		owned.add(p);
		let children;
		try { children = readFileSync(`/proc/${p}/task/${p}/children`, 'utf8'); } catch { return; }
		for (const child of children.trim().split(/\s+/)) collect(Number(child));
	}
	collect(pid);
	return [...owned].reverse().filter((p) => signalIfOwned(p, root, sig));
}
export async function stopSandboxRunners(root) {
	// Even if setup failed before a status file was written, discover our marked
	// processes (including orphaned tools) independently of the run directory.
	const live = () => readdirSync('/proc').map(Number).filter((p) => belongs(p, root));
	for (const pid of live()) signalIfOwned(pid, root, 'SIGTERM');
	for (let i = 0; i < 30 && live().length; i++) await delay(100);
	for (const pid of live()) signalIfOwned(pid, root, 'SIGKILL');
	for (let i = 0; i < 30 && live().length; i++) await delay(100);
	if (live().length) throw new Error('sandbox processes still running');
}

/** Setup and teardown errors count even when all recorded steps passed. */
export async function runE2eSuite(name, suite, results) {
	try { await suite(); } catch (err) {
		if (!results.some((r) => !r.ok && r.err === err)) {
			results.push({ name, ok: false, err });
			console.error(`${name}: ${err.message}`);
		}
	}
}
