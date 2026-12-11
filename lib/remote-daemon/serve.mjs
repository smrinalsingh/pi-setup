import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HubConnection } from '../remote-control/connection.ts';
import { CONFIG_FILE, normalizeHubUrl, samePairing } from '../remote-control/config.ts';
import { daemonPath, listenLocal, privateDirectory, probeSocket } from '../remote-control/takeover-local.mjs';
import { SessionHost } from './host.mjs';
import { Refusal, refuse } from './policy.mjs';
import { acquireInstance, agentDirectory, readPrivate } from './storage.mjs';
import { DaemonSocket } from './socket.mjs';
import { installedVersion, STATUS_FILE, statusWriter } from './status.mjs';
import { AUTH_LIMIT, FRAME_LIMIT } from './wire.mjs';

export const DAEMON_VERSION = installedVersion();
const logLine = text => process.stderr.write(`pi-rc: ${text}\n`);
const tokenKey = token => createHash('sha256').update(token).digest('hex');

function readPairing(dir) {
	try {
		const { deviceId, token, hubUrl, hubPin } = readPrivate(join(dir, CONFIG_FILE), AUTH_LIMIT);
		if (![deviceId, token, hubUrl].every(s => typeof s === 'string' && s.trim())) return;
		const hub = normalizeHubUrl(hubUrl, hubPin);
		return { deviceId, token, hubUrl, hubPin: hub.hubPin, tunnelUrl: hub.tunnelUrl, url: hub.ws.replace(/\/agent$/, '/daemon') };
	} catch { /* Missing, unreadable and invalid pairings all wait for /rc pair. */ }
}

export async function serve({ dir = agentDirectory(), now = Date.now, idleNow, log = logLine } = {}) {
	const release = acquireInstance(dir);
	const refusedTokens = new Set();
	let host, conn, paired, interval, finish, draining, writeStatus, connectedTakeover;
	let local, binding, localWarned, stopping = false;
	let hubState = 'detached', waiting = false, warned = false;
	const done = new Promise(ok => { finish = ok; });
	const publish = hosted => {
		try {
			writeStatus(hubState, hosted);
			warned = false;
		} catch {
			// Diagnostics must not interrupt hosted work; avoid advertising a known stale snapshot.
			if (!warned) log('cannot update daemon status file');
			warned = true;
			try { rmSync(join(dir, STATUS_FILE), { force: true }); } catch {}
		}
	};
	const sendState = (connection, state) => {
		if (!connection?.ready) return;
		const frame = { t: 'state', ...state };
		if (Buffer.byteLength(JSON.stringify(frame)) <= FRAME_LIMIT) return connection.send(frame);
		// Non-ASCII folder paths plus interrupted previews can fill a frame. State keys replace independently.
		const { folders, foldersOmitted, ...rest } = state;
		connection.send({ t: 'state', folders, ...(foldersOmitted ? { foldersOmitted } : {}) });
		connection.send({ t: 'state', ...rest });
	};
	const changed = () => {
		const state = host.state();
		publish(state.hosted);
		sendState(conn, state);
	};
	function detach(state = 'detached') {
		const old = conn;
		conn = paired = undefined;
		hubState = state;
		draining = Promise.all([old.stop(), host.endSessions()]).then(() => { draining = undefined; });
		publish(host.state().hosted);
	}
	const auth = p => {
		// The pre-auth frame is smaller; advertise the configured roots here and all found folders in state.
		const { capacity, hosted } = host.state();
		const folders = [...host.roots.values()].map(f => f.publicFolder);
		return {
			t: 'auth', v: 1, role: 'daemon', deviceId: p.deviceId, token: p.token,
			host: { piVersion: host.piVersion, daemon: DAEMON_VERSION, platform: process.platform },
			caps: host.takeover ? ['refresh', 'takeover'] : ['refresh'], folders, capacity, hosted
		};
	};
	async function localRequest(request) {
		const initial = readPairing(dir);
		const checkPairing = () => {
			const p = readPairing(dir);
			if (!samePairing(p, initial) || refusedTokens.has(tokenKey(p.token))) refuse('no_daemon');
		};
		try { return { ok: true, data: await host.local(request, checkPairing) }; }
		catch (e) { return { ok: false, error: e instanceof Refusal ? e.message : 'not_available' }; }
	}
	function syncLocal() {
		if (binding) return;
		if (!host.takeover) {
			if (local) {
				binding = local().finally(() => { binding = undefined; });
				local = undefined;
			}
			return;
		}
		if (local) return;
		binding = (async () => {
			try {
				const path = daemonPath();
				privateDirectory(dirname(path));
				if ((await probeSocket(path)).open) refuse('local takeover socket already in use');
				if (stopping || !host.takeover) return;
				local = await listenLocal(path, localRequest);
				localWarned = false;
			} catch {
				if (!localWarned) log('failure: cannot listen on local takeover socket');
				localWarned = true;
			}
		})().finally(() => { binding = undefined; });
	}
	function connect(p) {
		const recent = new Set();
		let pages, pagesKey;
		const checkPairing = () => {
			if (conn !== current) refuse('pairing changed');
			if (!samePairing(readPairing(dir), paired)) {
				detach();
				refuse('pairing changed');
			}
		};
		const current = new HubConnection({
			url: p.url,
			hubPin: p.hubPin,
			tunnel: p.tunnelUrl ? { url: p.tunnelUrl, credentials: { deviceId: p.deviceId, token: p.token } } : undefined,
			WebSocketImpl: DaemonSocket,
			auth: () => { checkPairing(); return auth(p); },
			onReady: () => {
				recent.clear();
				pages = {}; pagesKey = host.configKey;
				sendState(current, host.state());
				// A refresh hint lost while disconnected heals here (§16.3).
				host.checkAll();
			},
			onState: state => {
				if (state === 'unauthorized' || state === 'revoked') {
					refusedTokens.add(tokenKey(p.token));
					log(`connection: ${state}; pair again with /rc pair`);
					detach(state);
				} else {
					hubState = state;
					publish(host.state().hosted);
					if (state !== 'replaced') log(`connection: ${current.pinError?.message ?? current.tunnelError?.message ?? state}`);
				}
			},
			onMessage: async frame => {
				const gen = current.gen, deadline = now() + 30000;
				const sendReply = result => {
					if (gen === current.gen) current.send({ t: 'reply', reqId: frame.reqId, ...result });
				};
				try {
					checkPairing();
					const duplicateStart = ['start', 'resume'].includes(frame.cmd?.t) && recent.has(frame.reqId);
					recent.delete(frame.reqId);
					recent.add(frame.reqId);
					if (recent.size > 64) recent.delete(recent.values().next().value);
					if (duplicateStart) refuse('duplicate start request id');
					host.refresh();
					if (pagesKey !== host.configKey) { pages = {}; pagesKey = host.configKey; }
					await host.command(frame, { checkPairing, deadline, pages, reply: data => sendReply({ ok: true, data }) });
				} catch (e) {
					sendReply({ ok: false, error: e instanceof Refusal ? e.message : 'daemon operation failed' });
				}
			}
		});
		paired = p;
		connectedTakeover = host.takeover;
		conn = current;
		current.start();
	}
	function poll() {
		const p = readPairing(dir);
		if (conn && !samePairing(p, paired)) detach();
		host.sweep();
		syncLocal();
		if (conn && connectedTakeover !== host.takeover) {
			// Capabilities are negotiated in auth. Reconnect without ending any hosted work.
			const old = conn;
			conn = paired = undefined;
			void old.stop();
		}
		if (!conn && !draining) {
			if (p && !refusedTokens.has(tokenKey(p.token)) && Buffer.byteLength(JSON.stringify(auth(p))) <= AUTH_LIMIT - 4096) {
				waiting = false;
				connect(p);
			} else if (!waiting) {
				waiting = true;
				if (!p || !refusedTokens.has(tokenKey(p.token))) log('Not paired. Waiting; pair this machine with /rc pair in pi.');
				publish(host.state().hosted);
			}
		}
	}
	try {
		writeStatus = statusWriter(dir, DAEMON_VERSION);
		host = new SessionHost(dir, { now, idleNow, changed, log });
		process.on('SIGINT', finish);
		process.on('SIGTERM', finish);
		interval = setInterval(poll, 1000);
		poll();
		await done;
	} finally {
		clearInterval(interval);
		stopping = true;
		try {
			const children = host?.stop();
			await binding;
			await Promise.all([conn?.stop(), children, draining, local?.()]);
		} finally {
			process.off('SIGINT', finish);
			process.off('SIGTERM', finish);
			try {
				rmSync(join(dir, STATUS_FILE), { force: true });
			} finally {
				release();
			}
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	serve().catch(e => {
		logLine(e instanceof Refusal ? e.message : 'daemon failed');
		process.exitCode = e instanceof Refusal || (e.code === 'ENOENT' && e.path === agentDirectory()) ? 78 : 1;
	});
}
