import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

// In /proc/<pid>/stat the comm in parentheses can contain spaces and right parentheses.
function procStat(pid, root) {
	const dir = `${root}/${pid}`;
	if (statSync(dir).uid !== process.getuid()) return;
	const text = readFileSync(`${dir}/stat`, 'utf8');
	const [state, ...fields] = text.slice(text.lastIndexOf(') ') + 2).split(' ');
	if (state !== 'Z' && state !== 'X' && /^[0-9]+$/.test(fields[18] ?? '')) return { startTicks: fields[18] };
}

export function processStart(pid, root = '/proc') {
	if (!Number.isSafeInteger(pid) || pid <= 0) return;
	try { return procStat(pid, root)?.startTicks; }
	catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw e; }
}

export const HANDOFF_MS = 15000;

export async function waitForPredecessor({ pid, started, isOpen, cancelled, startOf = processStart, now = performance.now.bind(performance), pause = sleep, limit = HANDOFF_MS }) {
	const end = now() + limit;
	while (now() < end && !cancelled()) {
		if (startOf(pid) !== started && !await isOpen() && now() < end && !cancelled()) return true;
		await pause(Math.max(0, Math.min(100, end - now())));
	}
	return false;
}

export function olderPiProcesses({ root = '/proc', extension = new URL('../../extensions/remote-control.ts', import.meta.url) } = {}) {
	try {
		const mtime = statSync(extension).mtimeMs;
		const ticks = Number(execFileSync('/usr/bin/getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 1000 }));
		const boot = Number(readFileSync(`${root}/stat`, 'utf8').match(/^btime (\d+)$/m)?.[1]);
		if (!Number.isFinite(boot) || !(ticks > 0)) return;
		let old = 0;
		for (const leaf of readdirSync(root)) {
			if (!/^[0-9]+$/.test(leaf)) continue;
			try {
				const proc = procStat(leaf, root);
				if (!proc || (boot + Number(proc.startTicks) / ticks) * 1000 >= mtime) continue;
				const [exe, script] = readFileSync(`${root}/${leaf}/cmdline`, 'utf8').split('\0', 2);
				if (/(?:^|\/)pi$/.test(exe) || /(?:^|\/)node(?:js)?$/.test(exe) && /(?:^|\/)(?:pi|pi-coding-agent\/dist\/cli\.js)$/.test(script)) old++;
			} catch { /* Process exited or is not readable. */ }
		}
		return old;
	} catch { /* Can't read the installed extension or process clocks. */ }
}
