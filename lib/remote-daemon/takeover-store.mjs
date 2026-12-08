import { randomBytes } from 'node:crypto';
import { constants as C, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { cleanHubText } from '../remote-control/status.ts';
import { livePath, markerDirectory, markerPath, privateDirectory, probeSocket, requestLiveMove, sameFile } from '../remote-control/takeover-local.mjs';
import { foundFolderId, pathOK, sessionIdOK, refuse } from './policy.mjs';
import { readPrivate } from './storage.mjs';

export const CURSOR_TTL = 120000;
export const FOLDER_SCAN_MS = 60000;
const FOLDER_LIMIT = 128;
const DAY = 86400000;
const READ_LIMIT = 64 * 1024;
const FILE_LIMIT = 10000;
const SCAN_MS = 5000;
const PAGE_SIZE = 64;
const PAGE_BYTES = 128 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

const directory = (dir, stat) => stat.isDirectory() && stat.uid === process.getuid() && !stat.isSymbolicLink();
const ownedFile = stat => stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1;
const endsInId = ({ file }, id) => basename(file).endsWith(`_${id}.jsonl`);
export const insideRoot = (dir, path) => {
	const rel = relative(dir, path);
	return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
const absCwd = cwd => typeof cwd === 'string' && isAbsolute(cwd) && Buffer.byteLength(cwd) <= 4095 && !cwd.includes('\0');

function hasId(name, ids) {
	for (let i = name.indexOf('_'); i !== -1; i = name.indexOf('_', i + 1)) {
		if (ids.has(name.slice(i + 1, -6))) return true;
	}
	return false;
}

async function scanNames(dir, limit, ids) {
	const rows = [];
	const expired = () => performance.now() >= limit;
	try {
		const root = join(await realpath(dir), 'sessions');
		if (!directory(root, await lstat(root))) return { rows, partial: true };
		for await (const bucket of await opendir(root)) {
			if (expired()) return { rows, partial: true };
			if (!bucket.isDirectory()) continue;
			const folder = join(root, bucket.name);
			try {
				if (!directory(folder, await lstat(folder))) continue;
				for await (const leaf of await opendir(folder)) {
					if (expired() || (!ids && rows.length >= FILE_LIMIT)) return { rows, partial: true };
					if (leaf.isFile() && leaf.name.endsWith('.jsonl') && (!ids || hasId(leaf.name, ids))) rows.push({ file: join(folder, leaf.name) });
				}
			} catch (e) { if (e.code !== 'ENOENT') return { rows, partial: true }; }
		}
	} catch (e) { if (e.code !== 'ENOENT') return { rows, partial: true }; }
	return { rows, partial: false };
}

async function fileBytes(fd, offset, count) {
	const buf = Buffer.allocUnsafe(count);
	let used = 0;
	while (used < count) {
		const { bytesRead } = await fd.read(buf, used, count - used, offset + used);
		if (!bytesRead) break;
		used += bytesRead;
	}
	return buf.subarray(0, used);
}

function parseLine(line) {
	try { return JSON.parse(utf8.decode(line)); } catch { return undefined; }
}

function* completeLines(buf, from = 0) {
	for (let end; (end = buf.indexOf(10, from)) >= 0; from = end + 1) yield buf.subarray(from, end);
}

async function readCandidate(candidate, detailFor, cached) {
	const { file } = candidate;
	let fd;
	try {
		const folder = dirname(file);
		if (await realpath(folder) !== folder || !directory(folder, await lstat(folder))) return;
		fd = await open(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
		const s = await fd.stat();
		if (!ownedFile(s) || await realpath(`/proc/self/fd/${fd.fd}`) !== file) return;
		let info, head, lf;
		if (cached && sameFile(s, cached.stat) && s.size === cached.stat.size && s.mtimeMs === cached.stat.mtimeMs && s.ctimeMs === cached.stat.ctimeMs) {
			info = cached;
		} else {
			head = await fileBytes(fd, 0, Math.min(s.size, READ_LIMIT));
			lf = head.indexOf(10);
			if (lf < 0) return;
			const h = parseLine(head.subarray(0, lf));
			const startedAt = typeof h?.timestamp === 'string' ? Date.parse(h.timestamp) : NaN;
			if (h?.type !== 'session' || ![1, 2, 3].includes(h.version) || !sessionIdOK(h.id) || !endsInId(candidate, h.id) ||
				!Number.isSafeInteger(startedAt) || startedAt < 0 || !absCwd(h.cwd)) return;
			info = { file, sessionId: h.id, headerCwd: h.cwd, startedAt, lastUsedAt: Math.trunc(s.mtimeMs), stat: s };
		}
		if (!detailFor || Object.hasOwn(info, 'name') || !await detailFor(info.headerCwd)) return info;
		head ??= await fileBytes(fd, 0, Math.min(s.size, READ_LIMIT));
		lf ??= head.indexOf(10);
		if (lf < 0) return;
		let preview = null;
		for (const line of completeLines(head, lf + 1)) {
			const e = parseLine(line);
			if (e?.type !== 'message' || e.message?.role !== 'user') continue;
			const value = e.message.content;
			const text = typeof value === 'string' ? value : Array.isArray(value) ? value.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n') : '';
			preview = cleanHubText(text, 140) || null;
			break;
		}
		const offset = Math.max(0, s.size - READ_LIMIT);
		const tail = offset ? await fileBytes(fd, offset - 1, READ_LIMIT + 1) : head;
		let name = null;
		for (const line of completeLines(tail, offset ? tail.indexOf(10) + 1 || tail.length : 0)) {
			const e = parseLine(line);
			if (e?.type === 'session_info') name = cleanHubText(e.name, 200) || null;
		}
		return { ...info, name, preview };
	} catch { /* Gone, replaced, unowned or not a valid session. */ }
	finally { await fd?.close(); }
}

async function cwdSlot(headerCwd, roots) {
	try {
		const cwd = await realpath(headerCwd);
		if (!(await stat(cwd)).isDirectory() || !roots.some(f => insideRoot(f.path, cwd))) return;
		return { cwd, folder: roots.find(f => f.path === cwd)?.id ?? foundFolderId(cwd) };
	} catch { /* Invalid or missing cwd. */ }
}

async function realFolders(folders) {
	const found = await Promise.all([...folders].map(async ([id, f]) => {
		try {
			const path = await realpath(f.path);
			if (path === f.path && (await stat(path)).isDirectory()) return { id, path };
		} catch { /* Missing folder. */ }
	}));
	return found.filter(Boolean);
}

const displayCwd = (cwd, home) => cleanHubText(
	(cwd === home ? '~' : cwd.startsWith(home + sep) ? '~' + cwd.slice(home.length) : cwd).replace(/[\p{Zl}\p{Zp}]/gu, ''), 512);

function folderEntry(id, path, home, root = false) {
	return { path, publicFolder: {
		id, name: path === home ? '~' : cleanHubText(basename(path), 64) || '/', path: displayCwd(path, home),
		sessions: 0, lastUsedAt: 0, ...(root ? { root: true } : {})
	} };
}

function cursorFor(pages, snapshot, offset, now) {
	pages.cursors ??= new Map();
	for (const [cursor, entry] of pages.cursors) {
		if (entry.expires <= now) pages.cursors.delete(cursor);
	}
	const cursor = randomBytes(16).toString('hex');
	pages.cursors.set(cursor, { snapshot, offset, expires: now + CURSOR_TTL });
	return cursor;
}

export class TakeoverStore {
	constructor(dir, { env = process.env, now = Date.now, home = homedir() } = {}) {
		Object.assign(this, { dir, env, now, home });
	}

	async names(limit, renew = false) {
		if (this.scanning) return this.scanning;
		if (!renew && this.inventory && this.inventory.expires > this.now()) return this.inventory;
		this.scanning = scanNames(this.dir, limit).then(inventory => this.inventory = { ...inventory, expires: this.now() + FOLDER_SCAN_MS })
			.finally(() => { this.scanning = undefined; });
		return this.scanning;
	}

	async resolve(sessionId, folders) {
		if (!sessionIdOK(sessionId)) return;
		// Browsing may stop early; a command targeting an id must look for matches across the store.
		const inventory = await scanNames(this.dir, Infinity, new Set([sessionId]));
		return this.resolveCandidates(sessionId, inventory, folders);
	}

	async resolveCandidates(sessionId, inventory, folders, detail = false) {
		if (inventory.partial) return; // Can't prove uniqueness from an incomplete name lookup.
		let match;
		for (const file of inventory.rows) {
			if (!endsInId(file, sessionId)) continue;
			const candidate = await readCandidate(file, detail ? () => true : undefined);
			if (candidate?.sessionId !== sessionId) continue;
			if (match) return;
			match = candidate;
		}
		if (!match) return;
		const slot = await cwdSlot(match.headerCwd, folders);
		if (slot) return { ...match, ...slot };
	}

	// Last synchronous path checks with no await between them and spawn. The header was read
	// through a descriptor; reject replacements or changes since validation.
	beforeSpawn(record) {
		try {
			const s = lstatSync(record.file);
			if (ownedFile(s) && sameFile(s, record.stat) && s.ctimeMs === record.stat.ctimeMs &&
				realpathSync.native(record.file) === record.file && realpathSync.native(record.headerCwd) === record.cwd) return;
		} catch {}
		refuse('not_available');
	}

	async live(sessionId) {
		const path = livePath(sessionId, this.env);
		try {
			privateDirectory(dirname(dirname(path)), false);
			privateDirectory(dirname(path), false);
			return await probeSocket(path);
		} catch (e) {
			if (e.code === 'ENOENT') return { open: false };
			return { open: true }; // A broken runtime namespace is not safe to reopen through.
		}
	}

	rootFolders(folders) {
		return new Map([...folders].map(([id, f]) => [id, folderEntry(id, f.path, this.home, true)]));
	}

	async catalogue(roots) {
		const limit = performance.now() + SCAN_MS;
		const [inventory, resolved] = await Promise.all([this.names(limit, true), realFolders(roots)]);
		const folders = this.rootFolders(roots), byFolder = new Map(), byCwd = new Map();
		const slotFor = cwd => {
			if (!byCwd.has(cwd)) byCwd.set(cwd, cwdSlot(cwd, resolved));
			return byCwd.get(cwd);
		};
		const seen = new Map(), candidates = [], rows = [], records = new Map();
		let partial = inventory.partial;
		// Cache display text across queries and scans while the file is unchanged.
		for (let i = 0; i < inventory.rows.length; i += 16) {
			if (performance.now() >= limit) { partial = true; break; }
			await Promise.all(inventory.rows.slice(i, i + 16).map(async candidate => {
				const record = await readCandidate(candidate, slotFor, this.catalogueRecords?.get(candidate.file));
				if (!record) return;
				records.set(record.file, record);
				const id = record.sessionId;
				seen.set(id, (seen.get(id) ?? 0) + 1);
				const slot = await slotFor(record.headerCwd);
				if (slot) candidates.push({ path: slot.cwd, row: this.row(record, slot) });
			}));
		}
		this.catalogueRecords = records;
		candidates.sort((a, b) => b.row.lastUsedAt - a.row.lastUsedAt || a.row.sessionId.localeCompare(b.row.sessionId));
		for (const { path, row } of candidates) {
			if (seen.get(row.sessionId) > 1) continue;
			const id = row.folder;
			if (!folders.has(id)) folders.set(id, folderEntry(id, path, this.home));
			const folder = folders.get(id).publicFolder;
			folder.sessions++;
			folder.lastUsedAt = Math.max(folder.lastUsedAt, row.lastUsedAt);
			if (!byFolder.has(id)) byFolder.set(id, []);
			byFolder.get(id).push(row);
			rows.push(row);
		}
		const ordered = [...folders].sort(([a, x], [b, y]) => y.publicFolder.lastUsedAt - x.publicFolder.lastUsedAt || a.localeCompare(b));
		return { folders: new Map(ordered.slice(0, FOLDER_LIMIT)), foldersOmitted: Math.max(0, ordered.length - FOLDER_LIMIT),
			byFolder, rows, recent: rows.slice(0, 1000).map(({ folder, ...row }) => row), partial };
	}

	row({ sessionId, name, preview, startedAt, lastUsedAt }, { cwd, folder }) {
		return { sessionId, name, preview, cwd: displayCwd(cwd, this.home), startedAt, lastUsedAt, folder };
	}

	async page({ list, rows, cursor, pages, limit, hosted, partial }) {
		let start = 0, snapshot = { list, rows, partial };
		if (cursor) {
			const entry = pages.cursors?.get(cursor);
			if (!entry || entry.snapshot.list !== list || entry.expires <= this.now()) refuse('not_available');
			snapshot = entry.snapshot;
			({ rows, partial } = snapshot);
			start = entry.offset;
		}
		const selected = rows.slice(start, start + limit);
		if (list === 'recent') {
			let bytes = 512; // Envelope, request id and cursor.
			for (let i = 0; i < selected.length; i++) {
				bytes += Buffer.byteLength(JSON.stringify(selected[i])) + 32; // includes open/hosted and comma
				if (bytes > PAGE_BYTES) { selected.length = i; break; }
			}
		}
		const offset = start + selected.length;
		const sessions = await this.withLive(selected, hosted);
		const next = offset < rows.length ? cursorFor(pages, snapshot, offset, this.now()) : null;
		return { sessions, next, ...(list === 'recent' ? { partial } : { total: rows.length }) };
	}

	recent(cursor, pages, catalogue, hosted) {
		return this.page({ list: 'recent', rows: catalogue.recent, cursor, pages, limit: PAGE_SIZE, hosted, partial: catalogue.partial });
	}

	folderSessions({ folder, cursor, limit }, pages, catalogue, hosted) {
		if (!cursor && !catalogue.folders.has(folder)) refuse('not_available');
		return this.page({ list: folder, rows: catalogue.byFolder.get(folder) ?? [], cursor, pages, limit, hosted });
	}

	async search(q, catalogue, hosted) {
		const query = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'), selected = [];
		for (const row of catalogue.rows) {
			if (![row.name, row.preview, row.cwd, row.sessionId].some(text => typeof text === 'string' && query.test(text))) continue;
			selected.push(row);
			if (selected.length === 50) break;
		}
		return { sessions: await this.withLive(selected, hosted), partial: catalogue.partial };
	}

	async withLive(rows, hosted) {
		const open = await Promise.all(rows.map(row => this.live(row.sessionId)));
		const running = hosted();
		return rows.map((row, i) => ({ ...row, open: open[i].open, hosted: running.has(row.sessionId) }));
	}

	async move(record, timeout, identify) {
		const path = livePath(record.sessionId, this.env);
		try {
			privateDirectory(dirname(dirname(path)), false);
			privateDirectory(dirname(path), false);
			return await requestLiveMove(path, hello => {
				if (hello?.v !== 1 || hello.sessionId !== record.sessionId || hello.mode !== 'tui' || !pathOK(hello.file) ||
					!Number.isSafeInteger(hello.pid) || hello.pid <= 0) return false;
				try { if (realpathSync.native(hello.file) !== record.file) return false; }
				catch { return false; }
				return identify(hello.pid);
			}, timeout);
		} catch { return undefined; }
	}

	marker(sessionId) {
		try {
			privateDirectory(markerDirectory(this.dir), false);
			const path = markerPath(this.dir, sessionId);
			const stat = lstatSync(path);
			if (!ownedFile(stat)) return;
			const value = readPrivate(path, READ_LIMIT);
			if (value.v === 1 && value.sessionId === sessionId && typeof value.file === 'string') return { path, stat, value };
		} catch { /* Absent or invalid marker. */ }
	}

	dismiss(marker) {
		try { if (marker && sameFile(marker.stat, lstatSync(marker.path))) unlinkSync(marker.path); }
		catch (e) { if (e.code !== 'ENOENT') throw e; }
	}

	async interrupted(folders, hosted) {
		const found = [];
		const dir = markerDirectory(this.dir);
		const limit = performance.now() + SCAN_MS, oldest = this.now() - 7 * DAY;
		try {
			privateDirectory(dir, false);
			let count = 0;
			for await (const leaf of await opendir(dir)) {
				if (++count > FILE_LIMIT || performance.now() >= limit) break;
				if (!leaf.isFile() || !leaf.name.endsWith('.json')) continue;
				const id = leaf.name.slice(0, -5);
				if (!sessionIdOK(id) || hosted.has(id)) continue;
				const marker = this.marker(id);
				if (marker && marker.stat.mtimeMs >= oldest) found.push(marker);
			}
		} catch { return []; }
		const result = [];
		if (!found.length) return result;
		const roots = await realFolders(folders);
		let inventory = await this.names(limit);
		if (inventory.partial) inventory = await scanNames(this.dir, limit, new Set(found.map(({ value }) => value.sessionId)));
		for (const { value, stat } of found.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)) {
			if (result.length >= 16 || performance.now() >= limit) break;
			const record = await this.resolveCandidates(value.sessionId, inventory, roots, true);
			if (!record || record.file !== value.file || (await this.live(value.sessionId)).open) continue;
			const { sessionId, name, preview, cwd } = record;
			result.push({ sessionId, name, preview, cwd: displayCwd(cwd, this.home), at: Math.trunc(stat.mtimeMs) });
		}
		return result;
	}
}

export { realFolders };
