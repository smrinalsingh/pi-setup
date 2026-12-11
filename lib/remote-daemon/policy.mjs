// Decisions on locally configured folders, hub intentions and previously hosted sessions. No I/O.
import { createHash } from 'node:crypto';
import { basename, isAbsolute, normalize } from 'node:path';

export class Refusal extends Error {}

export function refuse(reason) {
	throw new Refusal(reason);
}

export const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export const only = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k));
export const sessionIdOK = s => typeof s === 'string' && s.length <= 128 && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(s);
export const requestIdOK = s => typeof s === 'string' && s.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(s);
const folderIdOK = s => typeof s === 'string' && /^(?:f[a-f0-9]{24}|d[a-f0-9]{16})$/.test(s);
const cursorOK = c => !Object.hasOwn(c, 'cursor') || typeof c.cursor === 'string' && /^[a-f0-9]{32}$/.test(c.cursor);
export const pathOK = p => typeof p === 'string' && isAbsolute(p) && Buffer.byteLength(p) <= 4095 &&
	!/[\p{Cc}\p{Cf}]/u.test(p) && normalize(p) === p && (p === '/' || !p.endsWith('/'));

export const DEFAULT_IDLE_CLOSE_MINUTES = 10;

export function parseDaemonConfig(value) {
	if (!only(value, ['version', 'folders', 'capacity', 'takeover', 'idleCloseMinutes']) || value.version !== 1 || !Array.isArray(value.folders) ||
		value.folders.length > 32 || !value.folders.every(pathOK) || new Set(value.folders).size !== value.folders.length) {
		refuse('invalid remote-daemon.json: expected up to 32 canonical absolute folders');
	}
	// Leave space for all 16 hosted IDs, device credentials and metadata in the 64 KiB auth frame.
	if (Buffer.byteLength(JSON.stringify(value.folders.map(p => folderFor(p)))) > 56 * 1024) refuse('folder advertisement too large for auth');
	const capacity = value.capacity === undefined ? 4 : value.capacity;
	if (!Number.isInteger(capacity) || capacity < 1 || capacity > 16) refuse('capacity must be an integer from 1 to 16');
	if (Object.hasOwn(value, 'takeover') && typeof value.takeover !== 'boolean') refuse('takeover must be a boolean');
	const idleCloseMinutes = value.idleCloseMinutes === undefined ? DEFAULT_IDLE_CLOSE_MINUTES : value.idleCloseMinutes;
	if (!Number.isInteger(idleCloseMinutes) || idleCloseMinutes < 0 || idleCloseMinutes > 1440) refuse('idleCloseMinutes must be an integer from 0 to 1440');
	return { version: 1, folders: value.folders, capacity, idleCloseMinutes, ...(value.takeover ? { takeover: true } : {}) };
}

export const foundFolderId = path => 'd' + createHash('sha256').update(path).digest('hex').slice(0, 16);

export function folderFor(path, home) {
	const id = 'f' + createHash('sha256').update(path).digest('hex').slice(0, 24);
	return {
		id,
		name: basename(path) || '/',
		path: path === home ? '~' : home && path.startsWith(home + '/') ? '~' + path.slice(home.length) : path
	};
}

export function commandOf(frame) {
	if (!only(frame, ['t', 'cmd', 'reqId']) || frame.t !== 'cmd' || !requestIdOK(frame.reqId)) refuse('invalid command envelope');
	const c = frame.cmd;
	if (!object(c)) refuse('invalid command');
	const folderOK = folderIdOK(c.folder);
	switch (c.t) {
		case 'start':
			if (only(c, ['t', 'folder', 'resume']) && folderOK && (!Object.hasOwn(c, 'resume') || sessionIdOK(c.resume))) return c;
			break;
		case 'sessions':
			if (only(c, ['t', 'folder']) && folderOK) return c;
			break;
		case 'stop':
		case 'refresh':
		case 'resume':
		case 'move':
		case 'dismiss_interrupted':
			if (only(c, ['t', 'sessionId']) && sessionIdOK(c.sessionId)) return c;
			break;
		case 'recent':
			if (only(c, ['t', 'cursor']) && cursorOK(c)) return c;
			break;
		case 'folder_sessions':
			if (only(c, ['t', 'folder', 'limit', 'cursor']) && folderOK && Number.isInteger(c.limit) && c.limit >= 1 && c.limit <= 50 && cursorOK(c)) return c;
			break;
		case 'search':
			if (only(c, ['t', 'q']) && typeof c.q === 'string' && c.q.length >= 1 && c.q.length <= 200 && [...c.q].length <= 100) return c;
			break;
	}

	refuse('unknown or invalid command');
}

export function checkCapacity(count, capacity) {
	if (count >= capacity) refuse('capacity reached');
}

export function resumeRecord(records, id, folder, running) {
	const r = records.find(r => r.sessionId === id);
	if (!r) refuse('not a session this daemon started');
	if (r.folder !== folder) refuse('session belongs to another folder');
	if (running.has(id)) refuse('session is already hosted');
	return r;
}

export function recordOK(r) {
	return only(r, ['sessionId', 'folder', 'file', 'name', 'startedAt', 'lastUsedAt']) &&
		sessionIdOK(r.sessionId) && folderIdOK(r.folder) && pathOK(r.file) && r.file.endsWith('.jsonl') &&
		(r.name === null || (typeof r.name === 'string' && r.name.length <= 200)) &&
		[r.startedAt, r.lastUsedAt].every(n => Number.isSafeInteger(n) && n >= 0);
}

export function remember(records, record, running) {
	const sorted = [...records.filter(r => r.sessionId !== record.sessionId), record].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
	// Do not evict a still-hosted session for a newer stopped one.
	return [...sorted.filter(r => running.has(r.sessionId)), ...sorted.filter(r => !running.has(r.sessionId))].slice(0, 200);
}

export function previousSessions(records, folder, running, fileExists) {
	return records.filter(r => r.folder === folder && !running.has(r.sessionId) && fileExists(r.file)).sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, 20).map(({ sessionId, name, startedAt, lastUsedAt }) => ({ sessionId, name, startedAt, lastUsedAt }));
}

export class Activity {
	constructor(now = Date.now, idleNow = () => performance.now()) {
		this.now = now;
		this.idleNow = idleNow;
		this.last = now();
		this.restart();
		this.busy = false;
		this.compacting = false;
		this.queued = false;
	}

	restart() {
		this.lastIdleReset = this.idleNow();
	}

	used() {
		this.restart();
		this.last = this.now();
	}

	observe(r) {
		// RPC replies and UI decorations (including the viewer count in the footer) are not pi activity.
		if (typeof r.type !== 'string' || r.type === 'response' || r.type === 'extension_ui_request') return;
		this.used();
		if (r.type === 'agent_start' || r.type === 'agent_settled') this.busy = r.type === 'agent_start';
		if (r.type === 'compaction_start' || r.type === 'compaction_end') this.compacting = r.type === 'compaction_start';
		if (r.type === 'queue_update') this.queued = r.steering?.length > 0 || r.followUp?.length > 0;
	}

	observeState(state) {
		const busy = state.isStreaming === true, compacting = state.isCompacting === true, queued = state.pendingMessageCount > 0;
		if (this.busy && !busy || this.compacting && !compacting || this.queued && !queued) this.restart();
		Object.assign(this, { busy, compacting, queued });
	}

	reportHolds(r) {
		if (typeof r.busy !== 'boolean' || typeof r.dialog !== 'boolean' ||
			![r.shells, r.subagents].every(n => Number.isSafeInteger(n) && n >= 0) || ![null, 'armed', 'running'].includes(r.idleCompact)) return;
		const old = this.holds;
		this.holds = { busy: r.busy, dialog: r.dialog, shells: r.shells, subagents: r.subagents, idleCompact: r.idleCompact };
		if (!old || old.busy && !r.busy || old.dialog && !r.dialog || old.shells > r.shells || old.subagents > r.subagents ||
			old.idleCompact !== null && r.idleCompact === null) this.restart();
	}

	expired(minutes) {
		const h = this.holds;
		return minutes > 0 && !!h && !h.busy && !h.dialog && !h.shells && !h.subagents && h.idleCompact === null &&
			!this.busy && !this.compacting && !this.queued && this.idleNow() - this.lastIdleReset >= minutes * 60_000;
	}
}

export function stopStages(eof, signal, timers = globalThis) {
	eof();
	const term = timers.setTimeout(() => signal('SIGTERM'), 10000);
	const kill = timers.setTimeout(() => signal('SIGKILL'), 15000);
	return () => {
		timers.clearTimeout(term);
		timers.clearTimeout(kill);
	};
}
