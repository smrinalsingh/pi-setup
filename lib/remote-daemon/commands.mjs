import { parseDaemonConfig, refuse } from './policy.mjs';
import { loadedUnitProblem } from './service.mjs';
import { versionLine } from './status.mjs';

export const help = `Usage: pi-rc COMMAND
  install [--yes] <folder>…   Allow panel starts; install or replace the user service
  folders add|remove <folder>…   Change the running daemon's configured roots
  folders list                List the configured roots
  takeover on|off             Allow or disallow taking over saved terminal sessions
  status                      Show service, hub, roots, sessions, idle closing, takeover, versions and lingering
  restart                     Restart the service (ends its hosted sessions)
  uninstall                   Stop and remove service/config; keep the record for resume
  uninstall --purge           Also remove resume record, status and PID; both forms keep pairing and session files
  serve                       Run the daemon in the foreground
  --help                      Show this help`;

export function parseArgs([cmd, ...args]) {
	if (['status', 'restart', '--help'].includes(cmd) && !args.length) return { cmd };
	if (cmd === 'takeover' && args.length === 1 && ['on', 'off'].includes(args[0])) return { cmd, enabled: args[0] === 'on' };
	if (cmd === 'uninstall' && (!args.length || args.length === 1 && args[0] === '--purge')) return { cmd, purge: args.length > 0 };
	if (cmd === 'install' || cmd === 'folders') {
		const op = cmd === 'folders' ? args.shift() : 'install';
		if (op === 'list' && !args.length) return { cmd, op };
		if ((cmd === 'folders' && ['add', 'remove'].includes(op)) || cmd === 'install') {
			let yes = false, literal = false;
			const folders = [];
			for (const arg of args) {
				if (!literal && arg === '--') literal = true;
				else if (!literal && arg === '--yes' && cmd === 'install' && !yes) yes = true;
				else if (!literal && arg.startsWith('-')) refuse(`unexpected option ${arg}; see pi-rc --help`);
				else if (arg) folders.push(arg);
				else refuse('empty folder argument');
			}
			if (!folders.length) refuse('give at least one folder; see pi-rc --help');
			return { cmd, op, yes, folders };
		}
	}
	refuse(`unknown or incomplete command; see pi-rc --help`);
}

export function editFolders(config, op, paths) {
	const all = new Set(op === 'install' ? [] : config.folders);
	for (const path of new Set(paths)) {
		if (op !== 'remove') all.add(path);
		else if (!all.delete(path)) refuse(`folder is not configured: ${path}`);
	}
	if (!all.size) refuse('cannot remove the last folder; add another folder first or run pi-rc uninstall');
	return parseDaemonConfig({ ...config, folders: [...all] });
}

export function consent(folders, previous, action) {
	return `Any Home Assistant admin (anyone who can open the Pi panel) will be able to start a pi session on this machine, as you, in one of these folders, at any time, without anyone at it. Without pi-rc they can only drive sessions you chose to attach.
${folders.map(p => `  ${p}`).join('\n')}
The folder list limits where a session starts, not what it can reach. A prompt can run commands and touch files anywhere you can. For containment, use a separate account, container or VM.
${previous ? `This replaces the current folder list:\n${previous.map(p => `  ${p}`).join('\n') || '  (empty)'}\n` : ''}${action === 'restart' ? 'This will restart the service and end its hosted sessions.' : action === 'start' ? 'This will install and start the user service.' : 'The service will keep running without a restart.'}
This enables lingering for your account so the service can run after logout and reboot. Lingering stays on after uninstall.`;
}

export function hubOutcome(hub) {
	const next = {
		connected: 'The Pi panel can now start sessions.',
		detached: 'No usable pairing; pair this machine with /rc pair.',
		revoked: 'Pairing refused; pair again with /rc pair.',
		unauthorized: 'Pairing refused; pair again with /rc pair.',
		connecting: 'Cannot reach the hub yet; the daemon keeps trying.',
		retrying: 'Cannot reach the hub yet; the daemon keeps trying.',
		unsupported: 'Check the hub and daemon versions.',
		replaced: 'Check for another daemon using this pairing.'
	};
	return `Hub connection: ${hub}. ${next[hub]}`;
}

export function statusText({ state, unit, expectedPath, status, folders, installed, lingering, takeover = false, idleCloseMinutes, oldPi, transport }) {
	const problem = loadedUnitProblem(state, expectedPath);
	const service = !state ? `user systemd unavailable; unit file ${unit ? 'installed' : 'not installed'}` :
		state.LoadState === 'not-found' && state.ActiveState !== 'active' ? (unit ? 'unit file installed but not loaded' : 'not installed') :
		problem || !unit ? `not ours: ${problem || state.FragmentPath}` :
		`${state.ActiveState === 'active' ? 'running' : `not running (${state.ActiveState})`} / ${state.UnitFileState || state.LoadState}`;
	const own = unit && !problem && state.ActiveState === 'active' && status?.pid === Number(state.MainPID) ? status : undefined;
	const lines = [`Service: ${service}`];
	if (status && !own) {
		if (state && status.pid !== Number(state.MainPID)) lines.push(`a pi-rc daemon is running in a terminal (pid ${status.pid})`);
		else lines.push(`Live pi-rc daemon (pid ${status.pid}); service ownership unverified.`);
	}
	return [...lines, `Hub connection: ${own?.hub ?? 'unknown (no live service status)'}`,
		...(transport ? [`Hub transport (configured): ${transport}`] : []),
		`Roots: ${Array.isArray(folders) ? folders.join(', ') || 'none' : folders}`,
		`Hosted sessions: ${own ? own.hosted.join(', ') || 'none' : 'unknown (no live service status)'}`,
		...(idleCloseMinutes === undefined ? [] : [`Close when idle: ${idleCloseMinutes ? `after ${idleCloseMinutes} min` : 'off'}`]),
		versionLine(own?.version, installed), `Lingering: ${lingering}`,
		`Takeover: ${takeover == null ? 'unknown' : takeover ? 'on' : 'off'}`,
		`Pi processes older than the installed extension: ${oldPi ?? 'unknown'}${oldPi > 0 ? ' (restart or /reload them before taking sessions over)' : ''}`,
		...(takeover ? ['Folders are found automatically from saved sessions inside these roots.'] : [])].join('\n');
}
