// §20: same-user runtime sockets and marker paths, shared by pi and pi-rc.
import { createHash } from 'node:crypto';
import { constants as C, closeSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';

export const LOCAL_LIMIT = 64 * 1024;
export const LOCAL_MS = 30000;
const LIVE_REQUEST_MS = 500;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function runtimeDirectory(env = process.env) {
	return env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR) ? join(env.XDG_RUNTIME_DIR, 'pi-rc') : `/tmp/pi-rc-${process.getuid()}`;
}

export const livePath = (id, env) => join(runtimeDirectory(env), 'live', createHash('sha256').update(id).digest('hex').slice(0, 24) + '.sock');
export const daemonPath = env => join(runtimeDirectory(env), 'daemon.sock');
export const markerDirectory = dir => join(dir, 'remote-control-live');
export const markerPath = (dir, id) => join(markerDirectory(dir), id + '.json');

export function privateDirectory(dir, create = true) {
	if (create) {
		try { mkdirSync(dir, { mode: 0o700 }); }
		catch (e) { if (e.code !== 'EEXIST') throw e; }
	}
	const s = lstatSync(dir);
	if (!s.isDirectory() || s.uid !== process.getuid() || (s.mode & 0o777) !== 0o700) throw Error('runtime directory is not private');
}

// Keep the prescribed pathname even with a long XDG_RUNTIME_DIR. Linux resolves a short descriptor
// alias for bind/connect; a listener holds that descriptor until Node has unlinked the socket on close.
function shortPath(path) {
	if (Buffer.byteLength(path) < 108) return { path, close: () => {} };
	const fd = openSync(dirname(path), C.O_DIRECTORY | C.O_RDONLY | C.O_NOFOLLOW);
	return { path: `/proc/self/fd/${fd}/${path.slice(path.lastIndexOf('/') + 1)}`, close: () => closeSync(fd) };
}

function encode(value) {
	const line = JSON.stringify(value) + '\n';
	if (Buffer.byteLength(line) > LOCAL_LIMIT) throw Error('local frame too large');
	return line;
}

function readLine(socket, receive, invalid) {
	let size = 0, parts = [];
	const data = chunk => {
		const lf = chunk.indexOf(10);
		size += lf < 0 ? chunk.length : lf + 1;
		if (size > LOCAL_LIMIT || (lf >= 0 && lf !== chunk.length - 1)) {
			socket.off('data', data);
			return invalid();
		}
		parts.push(lf < 0 ? chunk : chunk.subarray(0, lf));
		if (lf < 0) return;
		socket.off('data', data);
		let value;
		try { value = JSON.parse(utf8.decode(Buffer.concat(parts))); }
		catch { return invalid(); }
		parts = [];
		receive(value);
	};
	socket.on('data', data);
}

function ownedSocket(path) {
	try {
		const s = lstatSync(path);
		if (!s.isSocket() || s.uid !== process.getuid()) throw Error('invalid local socket');
		return s;
	} catch (e) {
		if (e.code !== 'ENOENT') throw e;
	}
}

export const sameFile = (a, b) => !!a && !!b && a.ino === b.ino && a.dev === b.dev;

async function exchange(path, request, timeout, identify) {
	const alias = shortPath(path);
	try {
		return await new Promise(resolve => {
			let open = false;
			const socket = createConnection({ path: alias.path });
			const done = (value, dead = false) => {
				clearTimeout(timer);
				socket.destroy();
				resolve({ open, value, dead });
			};
			const timer = setTimeout(done, timeout);
			socket.on('connect', () => {
				open = true;
				if (request && !identify) socket.write(request);
			});
			socket.on('error', e => done(undefined, e.code === 'ECONNREFUSED' || e.code === 'ENOENT'));
			socket.on('end', () => done());
			readLine(socket, value => {
				if (!identify) return done(value);
				if (!identify(value)) return done();
				readLine(socket, done, () => done());
				socket.write(request);
			}, () => done());
		});
	} finally {
		alias.close();
	}
}

export async function probeSocket(path, timeout = 250) {
	const before = ownedSocket(path);
	if (!before) return { open: false };
	const result = await exchange(path, undefined, timeout);
	if (!result.open && result.dead) {
		// Another process may have replaced the old filesystem entry in the meantime.
		if (sameFile(before, ownedSocket(path))) {
			try { unlinkSync(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
		} else if (ownedSocket(path)) return { open: true };
		return { open: false };
	}
	return { open: true, value: result.value }; // An unknown connection failure is not a dead socket.
}

export async function listenLocal(path, handle, { greeting, timeout = LOCAL_MS } = {}) {
	const alias = shortPath(path);
	const peers = new Set();
	const server = createServer({ allowHalfOpen: true }, socket => {
		peers.add(socket);
		let received = false;
		socket.once('end', () => { if (!received) socket.end(); });
		const timer = setTimeout(() => socket.destroy(), timeout);
		socket.on('close', () => { peers.delete(socket); clearTimeout(timer); });
		socket.on('error', () => socket.destroy());
		let requestTimer;
		if (greeting) {
			if (!handle) return socket.end(encode(greeting));
			socket.write(encode(greeting));
			requestTimer = setTimeout(() => socket.end(), LIVE_REQUEST_MS);
			socket.once('close', () => clearTimeout(requestTimer));
		}
		readLine(socket, async value => {
			received = true;
			clearTimeout(requestTimer);
			let after, line;
			try { line = encode(await handle(value, fn => { after = fn; })); }
			catch { after?.(false); after = undefined; line = encode({ ok: false, error: 'not_available' }); }
			if (socket.destroyed) return after?.(false);
			socket.end(line, error => after?.(!error));
		}, () => socket.destroy());
	});
	server.maxConnections = 32;
	try {
		await new Promise((resolve, reject) => {
			server.once('error', reject);
			server.listen(alias.path, () => { server.off('error', reject); resolve(); });
		});
	} catch (e) { alias.close(); throw e; }
	server.unref();
	return () => new Promise(resolve => {
		for (const socket of peers) socket.destroy();
		server.close(() => { alias.close(); resolve(); });
	});
}

export async function requestLiveMove(path, identify, timeout = LOCAL_MS) {
	if (!ownedSocket(path)) return;
	const { value } = await exchange(path, encode({ v: 1, t: 'move' }), Math.min(timeout, LOCAL_MS), identify);
	return value;
}

export function moveError(error) {
	return ['busy', 'blocked', 'not_available', 'no_daemon', 'timeout', 'in_use'].includes(error) ? error : 'not_available';
}

export async function daemonRequest(request, env = process.env, timeout = LOCAL_MS) {
	const path = daemonPath(env);
	let value;
	try {
		privateDirectory(dirname(path), false);
		if (ownedSocket(path)) ({ value } = await exchange(path, encode(request), timeout));
	} catch { /* no usable local daemon */ }
	if (value?.ok !== true) throw Error(typeof value?.error === 'string' ? value.error : 'no_daemon');
	return value.data;
}
