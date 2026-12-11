import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setImmediate as immediate, setTimeout as sleep } from 'node:timers/promises';
import { CONFIG_FILE, hubTransportLabel, isPaired, normalizeHubUrl, samePairing } from '../remote-control/config.ts';
import { consent, editFolders, help, hubOutcome, parseArgs, statusText } from './commands.mjs';
import { refuse } from './policy.mjs';
import { olderPiProcesses } from './process.mjs';
import { checkUnitRuntime, existingUnit, linger, loadedUnitProblem, machine, probePiVersion, serviceState, serviceUnit, shQuote, systemctl, UNIT, unitAgent } from './service.mjs';
import { installedVersion, olderVersion, runningStatus, STATUS_FILE } from './status.mjs';
import { whileDaemonStopped, DAEMON_CONFIG, findPi, loadDaemonConfig, loadSessions, readPrivate, saveDaemonConfig, SESSION_RECORD, writePrivate } from './storage.mjs';
import { AUTH_LIMIT } from './wire.mjs';

const [node, ...argv] = process.argv.slice(2);
const m = machine();
const configFile = join(m.dir, DAEMON_CONFIG);
const remove = path => rmSync(path, { force: true });
const recover = 'Check pi-rc status; run pi-rc install with your folders to finish or pi-rc uninstall to undo.';

function pathsFor(args, config) {
	return args.folders.map(p => {
		const absolute = resolve(p);
		// Allow the owner to revoke a path even if it has since vanished or become a symlink.
		if (args.op === 'remove' && config.folders.includes(absolute)) return absolute;
		try {
			const path = realpathSync.native(p);
			if (statSync(path).isDirectory()) return path;
		} catch { /* use the same actionable explanation for all missing paths */ }
		refuse(`not an existing directory: ${JSON.stringify(p)}`);
	});
}

async function confirmed() {
	process.stdout.write('Type INSTALL to continue: ');
	const lines = createInterface({ input: process.stdin, terminal: false });
	try { for await (const line of lines) return line === 'INSTALL'; }
	finally { lines.close(); }
	return false;
}

function requireLoaded(text, state = serviceState()) {
	const problem = loadedUnitProblem(state, m.unit);
	if (problem) refuse(problem);
	if (!text || existingUnit(m) !== text) refuse(`generated unit changed: ${m.unit}`);
	return state;
}

const ownNames = [DAEMON_CONFIG, SESSION_RECORD, 'remote-daemon.lock', STATUS_FILE];
const leaf = path => lstatSync(path, { throwIfNoEntry: false });
function checkOwnFiles() {
	for (const name of ownNames) {
		const file = join(m.dir, name), st = leaf(file);
		if (st && !st.isFile()) refuse(`expected a regular file, not a link or other file type: ${file}`);
	}
}

function installPairing() {
	const file = join(m.dir, CONFIG_FILE);
	let p;
	try { p = readPrivate(file, AUTH_LIMIT); }
	catch (e) {
		if (e instanceof SyntaxError) refuse(`malformed pairing file ${file}: invalid JSON; repair it or pair again with /rc pair`);
		if (e.code !== 'ENOENT') refuse(`pairing file ${file} is unreadable or not a private 0600 regular file; repair it or pair again with /rc pair`);
	}
	if (p !== undefined) {
		const malformed = !p || typeof p !== 'object' || Array.isArray(p) ||
			['token', 'deviceId', 'hubUrl', 'hubPin'].some(k => k in p && (typeof p[k] !== 'string' || !p[k].trim())) ||
			Boolean(p.token) !== Boolean(p.deviceId) || (p.token && !p.hubUrl);
		if (malformed) refuse(`malformed pairing file ${file}; pair again with /rc pair`);
	}
	if (!isPaired(p)) refuse('machine is not paired; pair it with /rc pair first');
	try { normalizeHubUrl(p.hubUrl, p.hubPin); } catch { refuse('invalid paired hub URL or TLS pin; pair again with /rc pair'); }
	return p;
}

function preflight(args) {
	const pairing = installPairing();
	checkOwnFiles();
	const before = leaf(configFile) ? loadDaemonConfig(m.dir) : undefined;
	const beforeText = before && readFileSync(configFile, 'utf8');
	const config = editFolders(before || { version: 1, capacity: 16 }, 'install', pathsFor(args));
	loadSessions(m.dir);
	const oldUnit = existingUnit(m);
	unitAgent(m, oldUnit, true);
	const pi = findPi();
	const unit = serviceUnit(m, node, pi);
	const state = serviceState();
	if (!state) refuse('user systemd unavailable; nothing changed. Run this in your Linux user login.');
	if (state.LoadState !== 'not-found' || state.ActiveState === 'active' || state.FragmentPath) requireLoaded(oldUnit, state);
	if (!['', 'enabled', 'disabled'].includes(state.UnitFileState || '')) refuse(`unexpected unit state ${state.UnitFileState}; inspect systemctl --user status ${UNIT} before reinstalling`);
	if (!['active', 'inactive', 'failed'].includes(state.ActiveState)) refuse(`service is ${state.ActiveState}; check pi-rc status and try again`);
	let action = state.ActiveState !== 'active' ? 'start' : unit !== oldUnit ? 'restart' : undefined;
	if (!action) {
		const live = runningStatus(m.dir), installed = installedVersion();
		if (!live || live.pid !== Number(state.MainPID)) refuse('cannot verify the running service version; check pi-rc status before reinstalling');
		if (live.version !== installed) {
			if (!olderVersion(live.version, installed)) refuse('running version is not older than the installed version; use pi-rc restart for a deliberate version change');
			action = 'restart';
		}
	}
	probePiVersion(m, unit, node, pi);
	return { pairing, before, beforeText, config, unit, oldUnit, state, action };
}

// Type=exec confirms only the launcher exec. Require a live snapshot of the expected
// version from this activation; an offline hub is not a failed service start.
async function verifyStart(requireEnabled, waitForHub = true, checkSignal = () => {}) {
	const deadline = performance.now() + 10000;
	const version = installedVersion();
	let pid;
	for (;;) {
		checkSignal();
		const state = serviceState(Math.max(1, Math.ceil(deadline - performance.now())));
		if (loadedUnitProblem(state, m.unit) || (requireEnabled && state.UnitFileState !== 'enabled') || state.ActiveState !== 'active' ||
			!Number.isSafeInteger(Number(state.MainPID)) || Number(state.MainPID) < 1 || (pid && pid !== Number(state.MainPID))) break;
		pid = Number(state.MainPID);
		const status = runningStatus(m.dir);
		const ready = status?.pid === pid && status.version === version;
		const remaining = deadline - performance.now();
		if (ready && (!waitForHub || !['connecting', 'retrying'].includes(status.hub) || remaining <= 250)) return status.hub;
		if (remaining <= 250) break;
		await sleep(200);
	}
	refuse(`did not get live status from the expected ${UNIT} main process; see journalctl --user -u ${UNIT}`);
}

function resultState() {
	const s = serviceState();
	const files = `Unit file ${leaf(m.unit) ? 'present' : 'absent'}; config ${leaf(configFile) ? 'present' : 'absent'}.`;
	if (!s) return `${files} Service enabled: unknown; running: unknown (user systemd unavailable).`;
	if (s.LoadState === 'not-found' && s.ActiveState === 'inactive' && !s.UnitFileState) return `${files} Service enabled: no; running: no.`;
	const problem = loadedUnitProblem(s, m.unit);
	if (problem || !existingUnit(m, false)) return `${files} Service enabled: unknown; running: unknown (${problem || 'not a generated unit'}).`;
	const enabled = { enabled: 'yes', disabled: 'no' }[s.UnitFileState] || s.UnitFileState || 'unknown';
	const running = s.ActiveState === 'active' ? 'yes' : ['inactive', 'failed'].includes(s.ActiveState) ? `no (${s.ActiveState})` : s.ActiveState;
	return `${files} Service enabled: ${enabled}; running: ${running}.`;
}

async function install(args) {
	let plan;
	try { plan = preflight(args); }
	catch (e) { refuse(`install preflight: ${e.message}\nNothing installed or changed. Fix this and run pi-rc install again with your folders.`); }
	const { pairing, before, beforeText, config, unit, oldUnit, state, action } = plan;
	console.log(consent(config.folders, before?.folders, action));
	if (!args.yes && !await confirmed()) refuse('not confirmed; nothing changed');
	const currentPairing = installPairing();
	if (!samePairing(pairing, currentPairing)) refuse('pairing changed; nothing installed. Run pi-rc install again.');

	const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
	let interrupted;
	const onSignal = sig => { interrupted = sig; };
	const checkSignal = () => { if (interrupted) refuse(`interrupted by ${interrupted}`); };
	// Manager calls are synchronous. Yield to deliver a pending signal before the next change.
	const checkpoint = async () => { await immediate(); checkSignal(); };
	const configText = JSON.stringify(config, null, 2) + '\n';
	let step = 'prepare files';
	let configWritten = false, unitWritten = false, enableAttempted = false, startAttempted = false;
	let hub, lingering, sessionsEnded = false;
	for (const sig of signals) process.on(sig, onSignal);
	try {
		const prepare = () => {
			checkOwnFiles();
			if (existingUnit(m) !== oldUnit || (leaf(configFile) ? readFileSync(configFile, 'utf8') : undefined) !== beforeText) refuse('unit or config changed since preflight; run install again');
			// Write the removable unit first: an abrupt exit must not leave a new config
			// that plain uninstall (correctly) won't touch without a generated unit.
			if (unit !== oldUnit) {
				step = 'write user unit';
				mkdirSync(dirname(m.unit), { recursive: true });
				writePrivate(m.unit, unit);
				unitWritten = true;
			}
			if (configText !== beforeText) {
				step = 'write daemon config';
				writePrivate(configFile, configText);
				configWritten = true;
			}
		};
		if (action === 'start') whileDaemonStopped(m.dir, prepare);
		else prepare();
		if (unitWritten || action || state.UnitFileState !== 'enabled') {
			step = 'reload user manager';
			systemctl('daemon-reload');
			await checkpoint();
		}
		step = 'check loaded unit';
		const loaded = requireLoaded(unit);
		if ((state.ActiveState === 'active') !== (loaded.ActiveState === 'active') || state.MainPID !== loaded.MainPID) refuse('service activity changed since preflight; run install again');
		if (loaded.UnitFileState !== 'enabled') {
			step = 'enable service';
			enableAttempted = true;
			systemctl('enable', UNIT);
			await checkpoint();
		}
		if (action) {
			step = `${action} service`;
			requireLoaded(unit);
			await checkpoint();
			startAttempted = true;
			systemctl(action, UNIT);
			sessionsEnded = action === 'restart';
			await checkpoint();
		}
		step = 'verify enabled, running service';
		hub = await verifyStart(true, !!action, checkSignal);
		await checkpoint();
		step = 'enable lingering';
		lingering = linger(m.user, true);
		await checkpoint();
	} catch (e) {
		const errors = [];
		const undo = fn => { try { fn(); } catch (err) { errors.push(err.message); } };
		if (startAttempted && action === 'start') undo(() => { requireLoaded(unit); systemctl('stop', UNIT); });
		if (enableAttempted) undo(() => {
			// An override that appeared on enable's implicit reload bars *execution*,
			// not the standard disable of our fragment. Never disable a different one.
			const loaded = serviceState();
			if (loaded?.FragmentPath !== m.unit || existingUnit(m) !== unit) refuse(`cannot safely disable ${loaded?.FragmentPath || 'unidentified fragment'}`);
			systemctl('disable', UNIT);
		});
		if (configWritten) undo(() => {
			if (!leaf(configFile)?.isFile() || readFileSync(configFile, 'utf8') !== configText) refuse(`config changed during install; leaving ${configFile} alone`);
			if (before) writePrivate(configFile, beforeText); else remove(configFile);
		});
		if (unitWritten) {
			// Leave the generated unit removable if stopping/disabling it failed.
			if (oldUnit || !errors.length) undo(() => {
				if (existingUnit(m) !== unit) refuse(`unit changed during install; leaving ${m.unit} alone`);
				if (oldUnit) writePrivate(m.unit, oldUnit); else remove(m.unit);
			});
			undo(() => systemctl('daemon-reload'));
		}
		if (startAttempted && action === 'restart') {
			try {
				probePiVersion(m, oldUnit, node);
				requireLoaded(oldUnit);
				systemctl('restart', UNIT);
				sessionsEnded = true;
				await verifyStart(false, false);
			} catch (err) { errors.push(err.message); }
		}
		const sessions = sessionsEnded ? 'Hosted sessions were ended.' : startAttempted ? 'Any sessions hosted by a stopped process were ended.' : 'No service start or restart was attempted.';
		refuse(`${step}: ${e.message}\n${errors.length ? `Rollback incomplete: ${errors.join('; ')}. ` : ''}${resultState()} ${sessions}\n${recover}`);
	} finally { for (const sig of signals) process.off(sig, onSignal); }
	if (!lingering) console.error(`Lingering could not be enabled. To keep running after logout and reboot, run:\nsudo loginctl enable-linger ${shQuote(m.user)}`);
	else console.log('Lingering enabled.');
	if (!action && !unitWritten && !configWritten && !enableAttempted) console.log('Nothing changed in the service or config; no restart.');
	console.log(`Service: enabled and running.\n${hubOutcome(hub)}\nCheck: pi-rc status   Undo: pi-rc uninstall`);
}

function uninstall({ purge }) {
	const unit = existingUnit(m, false);
	if (!unit && !purge) { console.log('pi-rc is not installed; nothing removed.'); return; }
	unitAgent(m, unit, true);
	let step = 'check loaded unit', stopped = false;
	try {
		if (unit) {
			const state = serviceState();
			if (state?.LoadState !== 'not-found' || state.ActiveState === 'active' || state.FragmentPath) {
				requireLoaded(unit, state);
				step = 'stop service';
				systemctl('stop', UNIT);
				stopped = state.ActiveState === 'active';
				step = 'disable service';
				requireLoaded(unit);
				systemctl('disable', UNIT);
			} else if (state.UnitFileState) refuse(`unexpected state for unloaded unit: ${state.UnitFileState}`);
		}
		step = 'remove config';
		if (existsSync(m.dir)) whileDaemonStopped(m.dir, () => {
			for (const name of purge ? ownNames : [DAEMON_CONFIG]) remove(join(m.dir, name));
		});
		if (unit) {
			step = 'remove unit';
			if (existingUnit(m) !== unit) refuse(`generated unit changed: ${m.unit}`);
			remove(m.unit);
			step = 'reload user manager';
			try { systemctl('daemon-reload'); } catch (e) { writePrivate(m.unit, unit); throw e; }
		}
	} catch (e) {
		refuse(`${step}: ${e.message}. ${resultState()} ${stopped ? 'Hosted sessions were ended. ' : ''}Check pi-rc status and run pi-rc uninstall${purge ? ' --purge' : ''} again.`);
	}
	console.log(`${unit ? 'Service and daemon config removed.' : 'pi-rc is not installed; purged daemon files.'} Lingering unchanged (other services may need it).\n${purge ? `Forgot daemon resume record, status and PID in ${m.dir}` : `Kept ${join(m.dir, SESSION_RECORD)} for resume after reinstall`}.\nKept pairing at ${join(m.dir, CONFIG_FILE)} and all session files in their original locations.`);
}

function status() {
	const unit = existingUnit(m, false);
	const dir = unitAgent(m, unit);
	const state = serviceState();
	let folders = 'none', takeover = false, idleCloseMinutes;
	if (leaf(join(dir, DAEMON_CONFIG))) {
		try {
			const config = loadDaemonConfig(dir);
			folders = config.folders;
			takeover = config.takeover === true;
			idleCloseMinutes = config.idleCloseMinutes;
		} catch (e) { folders = e.message; takeover = null; }
	}
	let transport = 'not paired';
	try {
		const pairing = readPrivate(join(dir, CONFIG_FILE), AUTH_LIMIT);
		if (isPaired(pairing)) transport = hubTransportLabel(pairing.hubUrl, pairing.hubPin);
	} catch (e) {
		if (e.code !== 'ENOENT') transport = 'unknown (cannot read pairing)';
	}
	console.log(statusText({ state, unit: !!unit, expectedPath: m.unit, status: runningStatus(dir), folders, takeover, idleCloseMinutes, transport,
		oldPi: olderPiProcesses(), installed: installedVersion(), lingering: linger(m.user) }));
	if (unit) checkUnitRuntime(m, unit, node);
}

try {
	const args = parseArgs(argv);
	switch (args.cmd) {
		case '--help': console.log(help); break;
		case 'install': await install(args); break;
		case 'uninstall': uninstall(args); break;
		case 'status': status(); break;
		case 'takeover': {
			const dir = unitAgent(m, existingUnit(m), true);
			const config = loadDaemonConfig(dir);
			saveDaemonConfig(dir, { ...config, takeover: args.enabled });
			console.log(args.enabled ? 'Takeover is on. Pi Remote finds folders from saved sessions inside the configured roots. Admins can list and reopen those sessions and see first-message previews.' : 'Takeover is off.');
			break;
		}
		case 'restart': {
			const unit = existingUnit(m);
			if (!unit) refuse('service not installed; run pi-rc install with your folders first');
			unitAgent(m, unit, true);
			requireLoaded(unit);
			probePiVersion(m, unit, node);
			requireLoaded(unit);
			let restarted = false;
			try {
				systemctl('restart', UNIT);
				restarted = true;
				const hub = await verifyStart(false);
				console.log(`Service: running.\n${hubOutcome(hub)}\nCheck: pi-rc status`);
			} catch (e) { refuse(`${e.message}\n${resultState()} ${restarted ? 'Hosted sessions were ended.' : 'Any sessions hosted by a stopped process were ended.'} Check pi-rc status.`); }
			break;
		}
		case 'folders': {
			const dir = unitAgent(m, existingUnit(m), args.op !== 'list');
			if (args.op === 'list' && !leaf(join(dir, DAEMON_CONFIG))) { console.log('No folders configured; run pi-rc install with your folders.'); break; }
			let config;
			try { config = loadDaemonConfig(dir); } catch (e) { refuse(`repair ${join(dir, DAEMON_CONFIG)}: ${e.message}`); }
			if (args.op !== 'list') {
				config = editFolders(config, args.op, pathsFor(args, config));
				saveDaemonConfig(dir, config);
			}
			console.log(config.folders.join('\n') || 'No folders configured; run pi-rc install with your folders.');
		}
	}
} catch (e) {
	console.error(`pi-rc: ${e.message}`);
	process.exitCode = 1;
}
