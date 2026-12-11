import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { moveError, sameFile } from '../remote-control/takeover-local.mjs';
import { MOVE_WAIT_MS } from '../remote-control/takeover.ts';
import { HostedChild, hostedEnv } from './child.mjs';
import { checkCapacity, commandOf, folderFor, only, pathOK, previousSessions, Refusal, refuse, remember, resumeRecord, sessionIdOK } from './policy.mjs';
import { HANDOFF_MS, processStart, waitForPredecessor } from './process.mjs';
import { checkSessionFile, findPi, loadDaemonConfig, loadSessions, saveSessions, sessionFileExists, withFolder } from './storage.mjs';
import { FOLDER_SCAN_MS, insideRoot, realFolders, TakeoverStore } from './takeover-store.mjs';

// The daemon asks each hosted pi which session it runs (§16.3) this long after a change and this often anyway,
// so a missed hub hint heals.
export const RECHECK_AFTER_CHANGE_MS = 2000;
export const CHECK_EVERY_MS = 60000;
const MOVE_FAILURE_MS = 60000;
const MOVE_LIMIT = 16;

export class SessionHost {
	constructor(dir, { now = Date.now, idleNow, env = process.env, changed, log }) {
		this.dir = dir;
		this.now = now;
		this.idleNow = idleNow;
		this.env = hostedEnv(env, dir);
		this.changed = changed;
		this.log = log;
		this.children = new Set();
		this.resuming = new Set();
		this.moves = new Map();
		this.store = new TakeoverStore(dir, { env, now });
		this.interrupted = [];
		this.records = loadSessions(dir);
		this.refresh(true);
		this.pi = findPi(env);
		try {
			this.piVersion = execFileSync(this.pi, ['--version'], {
				cwd: dir,
				env: this.env,
				timeout: 5000,
				killSignal: 'SIGKILL',
				maxBuffer: 4096,
				stdio: ['ignore', 'pipe', 'ignore'],
				encoding: 'utf8'
			}).trim();
		} catch {
			refuse('could not read pi version');
		}
		if (!/^[a-zA-Z0-9._+-]{1,64}$/.test(this.piVersion)) refuse('invalid pi version');
	}

	refresh(initial = false) {
		let config;
		try {
			config = loadDaemonConfig(this.dir);
		} catch (e) {
			if (initial) throw e;
			// Do not start or idle-close sessions on a missing or malformed policy.
			config = { folders: [], capacity: this.capacity, idleCloseMinutes: 0 };
			if (this.configKey !== JSON.stringify(config)) this.log('failure: invalid daemon config; starts disabled');
		}
		const key = JSON.stringify(config);
		if (key === this.configKey) return;
		if (initial && !config.folders.length) refuse('remote-daemon.json has no folders');
		this.configKey = key;
		this.capacity = config.capacity;
		this.idleCloseMinutes = config.idleCloseMinutes;
		this.takeover = config.takeover === true;
		this.interrupted = [];
		this.interruptedAt = undefined;
		this.roots = new Map();
		for (const path of config.folders) {
			const publicFolder = folderFor(path, homedir());
			this.roots.set(publicFolder.id, { path, publicFolder });
		}
		this.catalogue = { folders: this.store.rootFolders(this.roots), foldersOmitted: 0 };
		this.foldersAt = undefined;
		if (!this.takeover) this.moves.clear();
		if (!initial) this.changed();
	}

	state() {
		return {
			folders: this.advertisedFolders(),
			capacity: this.capacity,
			hosted: [...this.children].filter(c => c.registered).map(({ sessionId, folder, startedAt }) => ({ sessionId, folder, startedAt })),
			...(this.takeover ? {
				...(this.catalogue.foldersOmitted ? { foldersOmitted: this.catalogue.foldersOmitted } : {}),
				interrupted: this.interrupted,
				moves: [...this.moves.values()].filter(m => m.accepted).map(({ sessionId, state, reason }) => ({ sessionId, state, ...(reason ? { reason } : {}) }))
			} : {})
		};
	}

	advertisedFolders() {
		return [...(this.takeover ? this.catalogue.folders : this.roots).values()].map(f => f.publicFolder);
	}

	scanFolders() {
		if (!this.takeover || this.closing || this.now() < (this.foldersAt ?? 0)) return this.foldersPending;
		if (this.foldersPending) return this.foldersPending;
		this.foldersAt = this.now() + FOLDER_SCAN_MS;
		const roots = this.roots;
		this.foldersPending = this.store.catalogue(roots).then(next => {
			if (this.closing || this.roots !== roots) return;
			const previous = this.advertisedFolders(), omitted = this.catalogue.foldersOmitted;
			this.catalogue = next;
			if (omitted !== next.foldersOmitted || JSON.stringify(previous) !== JSON.stringify(this.advertisedFolders())) this.changed();
		}).catch(() => this.log('failure: could not list folders')).finally(() => {
			this.foldersPending = undefined;
			if (this.foldersAt === undefined) this.scanFolders();
		});
		return this.foldersPending;
	}

	rescanAfterAction() {
		this.foldersAt = undefined;
		this.scanFolders();
	}

	running() {
		return new Set([...this.children].map(c => c.sessionId || c.expected?.sessionId).filter(Boolean));
	}

	// The record of what a hosted pi runs now, and of the sessions it ran before a fork (they stay resumable).
	save(c) {
		let updated = this.records;
		for (const r of c.previous ?? []) updated = remember(updated, r, this.running());
		updated = remember(updated, {
			sessionId: c.sessionId,
			file: c.file,
			folder: c.folder,
			name: c.name,
			startedAt: c.expected?.startedAt ?? c.startedAt,
			lastUsedAt: Math.max(c.startedAt, c.activity.last)
		}, this.running());
		saveSessions(this.dir, updated);
		this.records = updated;
		c.previous = undefined;
	}

	// After a change the record is written again until it succeeds; the failure is logged once.
	saveFollowed(c) {
		if (!c.unsaved) return;
		try {
			this.save(c);
			c.unsaved = c.saveFailed = false;
		} catch {
			if (!c.saveFailed) this.log('failure: cannot update session record');
			c.saveFailed = true;
		}
	}

	async command(frame, { checkPairing, deadline, reply, pages }) {
		const cmd = commandOf(frame);
		if (this.closing) refuse('daemon is stopping');
		if (cmd.t === 'stop' || cmd.t === 'refresh') {
			const child = [...this.children].find(c => c.registered && c.sessionId === cmd.sessionId);
			if (!child) refuse('session is not hosted by this daemon');
			child.activity.used();
			if (child.releasing || child.idleClosing || child.stopping && (cmd.t === 'refresh' || child.cancelStages)) refuse('session is already stopping');
			if (cmd.t === 'refresh') return reply({ sessionId: await this.ask(child) });
			await child.stop();
			return reply({});
		}
		this.refresh(); // A remove takes effect even if the polling tick hasn't fired yet.
		if (['resume', 'recent', 'dismiss_interrupted', 'folder_sessions', 'search', 'move'].includes(cmd.t)) {
			this.requireTakeover();
			if (cmd.t === 'resume') return this.resume(cmd.sessionId, { checkPairing, deadline, reply });
			if (cmd.t === 'move') return this.move(cmd.sessionId, { checkPairing, deadline, reply });
			if (['recent', 'folder_sessions', 'search'].includes(cmd.t)) {
				const roots = this.roots;
				await this.scanFolders();
				this.requireTakeover();
				if (roots !== this.roots || !this.catalogue.rows) refuse('not_available');
				const hosted = () => this.running();
				const data = await (cmd.t === 'recent' ? this.store.recent(cmd.cursor, pages, this.catalogue, hosted) :
					cmd.t === 'folder_sessions' ? this.store.folderSessions(cmd, pages, this.catalogue, hosted) : this.store.search(cmd.q, this.catalogue, hosted));
				this.requireTakeover();
				if (roots !== this.roots) refuse('not_available');
				checkPairing();
				return reply(data);
			}
			const marker = this.store.marker(cmd.sessionId);
			if (!marker) return reply({});
			if (this.running().has(cmd.sessionId) || (await this.store.live(cmd.sessionId)).open) refuse('in_use');
			this.requireTakeover();
			this.store.dismiss(marker);
			this.forgetInterrupted(cmd.sessionId);
			return reply({});
		}
		const folder = (this.takeover ? this.catalogue.folders : this.roots).get(cmd.folder);
		if (!folder) refuse('unknown folder');
		if (cmd.t === 'sessions') return reply({ sessions: previousSessions(this.records, cmd.folder, this.running(), sessionFileExists) });
		const expected = cmd.resume ? resumeRecord(this.records, cmd.resume, cmd.folder, this.running()) : undefined;
		const roots = this.roots;
		return this.launch({ path: folder.path, folder: cmd.folder, expected, checkPairing, deadline, reply, roots: this.takeover ? roots : undefined });
	}

	async launch({ path, folder, expected, checkPairing, deadline, reply, takeover = false, roots }) {
		if (expected) {
			if (this.running().has(expected.sessionId) || !takeover && this.resuming.has(expected.sessionId)) refuse('in_use');
			if ((await this.store.live(expected.sessionId)).open) refuse('in_use');
			if (this.running().has(expected.sessionId) || !takeover && this.resuming.has(expected.sessionId)) refuse('in_use');
		}
		const reserved = takeover ? 1 : 0;
		if (takeover) {
			this.requireTakeover();
			if (this.children.size + this.resuming.size - reserved >= this.capacity) refuse('busy');
			this.store.beforeSpawn(expected);
		} else checkCapacity(this.children.size + this.resuming.size, this.capacity);
		checkPairing();
		if (roots || takeover) {
			this.requireTakeover();
			if ((roots && this.roots !== roots) || ![...this.roots.values()].some(root => {
				try { return realpathSync.native(root.path) === root.path && insideRoot(root.path, path); } catch { return false; }
			})) refuse('not_available');
		}
		// No await between the last checks and reserving capacity and the session ID in children.
		const c = withFolder(path, cwd => {
			if (expected && !takeover) checkSessionFile(expected, path);
			if (this.now() >= deadline) refuse('start deadline exceeded');
			return new HostedChild({
				pi: this.pi,
				env: takeover ? { ...this.env, PI_RC_TAKEOVER: '1' } : this.env,
				cwd,
				folder,
				resume: expected,
				now: this.now,
				idleNow: this.idleNow,
				onSubagentHoldsUnavailable: () => {
					if (this.warnedSubagentHolds) return;
					this.warnedSubagentHolds = true;
					this.log('subagent liveness unavailable; keeping affected hosted sessions open');
				},
				deadline
			});
		});
		c.cwd = path;
		this.children.add(c);
		if (takeover) this.resuming.delete(expected.sessionId);
		void c.exited.then(clean => {
			this.children.delete(c);
			if (c.registered) {
				try {
					this.save(c);
				} catch {
					this.log('failure: cannot update session record');
				}
			}
			this.log(c.killed ? 'session stopped with SIGKILL' : clean && !c.failure ?
				(c.closedWhenIdle ? 'session closed when idle' : 'session stopped') : 'session failed');
			if (c.registered) {
				this.changed();
				this.rescanAfterAction();
			}
		});
		try {
			await c.ready;
			if (this.now() >= deadline) refuse(c.deadlineReason());
			if (this.closing || c.done || c.stopping) refuse('pi stopped during startup');
			if (!expected && this.records.some(r => r.sessionId === c.sessionId)) refuse('pi returned an existing session id');
			this.save(c);
			checkPairing();
			// Publish in this turn, after record I/O and before the status fsync.
			if (this.now() >= deadline) refuse(c.deadlineReason());
			c.registered = true;
			c.activity.restart();
			this.moves.delete(c.sessionId);
			c.checkedAt = this.now();
			reply({ sessionId: c.sessionId });
			this.log('session started');
			this.changed();
			this.rescanAfterAction();
		} catch (e) {
			c.stop();
			throw e;
		}
	}

	requireTakeover() {
		this.refresh();
		if (this.closing || !this.takeover) refuse('no_daemon');
	}

	async target(sessionId) {
		const key = this.configKey;
		const record = await this.store.resolve(sessionId, await realFolders(this.roots));
		this.requireTakeover();
		if (!record || key !== this.configKey) refuse('not_available');
		return record;
	}

	reserve(sessionId) {
		if (this.running().has(sessionId) || this.resuming.has(sessionId)) refuse('in_use');
		if (this.children.size + this.resuming.size >= this.capacity) refuse('busy');
		this.resuming.add(sessionId);
	}

	async resume(sessionId, { checkPairing, deadline, reply }, adopted) {
		const record = await this.target(sessionId);
		const key = this.configKey;
		if (adopted && (record.file !== adopted.file || !sameFile(record.stat, adopted.stat))) refuse('not_available');
		if (!adopted) this.reserve(sessionId);
		try {
			const marker = this.store.marker(sessionId);
			await this.launch({ path: record.cwd, folder: record.folder, expected: record, takeover: true, deadline,
				checkPairing: () => {
					if (this.configKey !== key) refuse('not_available');
					checkPairing();
				}, reply: data => {
					// The new child has normally overwritten this marker. Never delete its new live mark.
					try { this.store.dismiss(marker); } catch { this.log('failure: cannot remove interrupted marker'); }
					this.forgetInterrupted(sessionId);
					reply(data);
				} });
		} finally {
			this.resuming.delete(sessionId);
		}
	}

	async move(sessionId, { checkPairing, deadline, reply }) {
		const previous = this.moves.get(sessionId);
		if ((previous && (!previous.accepted || previous.state !== 'failed')) || (!previous && this.moves.size >= MOVE_LIMIT)) refuse('busy');
		if (this.running().has(sessionId) || this.resuming.has(sessionId)) refuse('not_available');
		const move = { sessionId, state: 'waiting', accepted: false };
		this.moves.set(sessionId, move);
		try {
			const record = await this.target(sessionId);
			checkPairing();
			const remaining = deadline - this.now();
			if (remaining <= 0) refuse('timeout');
			const result = await this.store.move(record, remaining, pid => {
				if (this.closing || this.moves.get(sessionId) !== move || this.running().has(sessionId) || this.resuming.has(sessionId)) return false;
				try { checkPairing(); } catch { return false; }
				move.pid = pid;
				return true;
			});
			if (result?.ok !== true) refuse(moveError(result?.error));
			move.accepted = true;
			if (move.state === 'waiting') move.expires = this.now() + MOVE_WAIT_MS + 5000;
			reply({});
			if (this.moves.get(sessionId) === move) this.changed();
		} finally {
			if (!move.accepted && this.moves.get(sessionId) === move) {
				if (previous && previous.expires > this.now()) this.moves.set(sessionId, previous);
				else this.moves.delete(sessionId);
			}
		}
	}

	moveState(move, state, reason) {
		if (!move || move.state === 'failed' || this.moves.get(move.sessionId) !== move) return;
		move.state = state;
		if (state === 'failed') {
			move.reason = moveError(reason);
			move.expires = this.now() + MOVE_FAILURE_MS;
			this.rescanAfterAction();
		}
		if (move.accepted) this.changed();
	}

	sweepMoves(now) {
		let removed = false;
		for (const [id, move] of this.moves) {
			if (!move.accepted || now < move.expires) continue;
			if (move.state === 'failed') { this.moves.delete(id); removed = true; }
			else if (move.state === 'waiting') this.moveState(move, 'failed', 'timeout');
		}
		if (removed) this.changed();
	}

	async local(request, checkPairing) {
		this.requireTakeover();
		if (request?.t === 'hosted' && only(request, ['t'])) {
			return { sessions: [...this.children].filter(c => c.registered && !c.stopping && sessionFileExists(c.file))
				.map(c => ({ sessionId: c.sessionId, name: c.name, cwd: c.cwd, busy: c.activity.busy || c.activity.compacting || c.activity.queued || !!c.releasing || !!c.idleClosing })) };
		}
		if (!sessionIdOK(request?.sessionId)) refuse('not_available');
		if (request.t === 'move_failed' && only(request, ['t', 'sessionId', 'pid', 'reason'])) {
			const move = this.moves.get(request.sessionId);
			if (!move?.pid || move.pid !== request.pid || moveError(request.reason) !== request.reason) refuse('not_available');
			checkPairing();
			this.moveState(move, 'failed', request.reason);
			return {};
		}
		if (request.t === 'release' && only(request, ['t', 'sessionId'])) return this.release(request.sessionId);
		if (request.t !== 'adopt' || !only(request, ['t', 'sessionId', 'file', 'pid', 'check']) ||
			!pathOK(request.file) || !Number.isSafeInteger(request.pid) || request.pid <= 0 ||
			(Object.hasOwn(request, 'check') && request.check !== true)) refuse('not_available');
		const { sessionId, file, pid } = request;
		const record = await this.target(sessionId);
		try { if (record.file !== realpathSync.native(file)) refuse('not_available'); }
		catch { refuse('not_available'); }
		if (request.check) return {}; // Eligibility only; capacity may change while the terminal waits for idle.
		const started = processStart(pid);
		const live = await this.store.live(sessionId);
		if (!started || processStart(pid) !== started || !live.open || live.value?.v !== 1 || live.value.sessionId !== sessionId ||
			live.value.pid !== pid || live.value.file !== file || live.value.mode !== 'tui') refuse('not_available');
		this.requireTakeover();
		checkPairing();
		this.reserve(sessionId);
		const key = this.configKey;
		const pendingMove = this.moves.get(sessionId);
		const move = pendingMove?.pid === pid && pendingMove.state === 'waiting' ? pendingMove : undefined;
		this.moveState(move, 'moving');
		void (async () => {
			const cancelled = () => this.closing || this.configKey !== key || move?.state === 'failed';
			try {
				if (await waitForPredecessor({ pid, started, isOpen: async () => (await this.store.live(sessionId)).open, cancelled })) {
					checkPairing();
					await this.resume(sessionId, { checkPairing, deadline: this.now() + 30000, reply: () => {} }, record);
				} else this.moveState(move, 'failed', cancelled() ? 'not_available' : 'timeout');
			} catch (error) {
				this.moveState(move, 'failed', error instanceof Refusal ? error.message : 'not_available');
				this.log('failure: could not resume moved session');
			} finally { this.resuming.delete(sessionId); }
		})();
		return {};
	}

	async release(sessionId) {
		const child = [...this.children].find(c => c.registered && c.sessionId === sessionId);
		if (!child || child.done || child.stopping || !sessionFileExists(child.file)) refuse('not_available');
		if (child.releaseBusy() || child.releasing || child.idleClosing) refuse('busy');
		child.releasing = true;
		let timer;
		try {
			if (child.following) await child.following;
			const current = await child.currentSession();
			this.requireTakeover();
			if (child.releaseBusy()) refuse('busy');
			if (current.sessionId !== sessionId || current.file !== child.file || child.done || child.stopping || !sessionFileExists(current.file)) refuse('not_available');
			const clean = await Promise.race([
				child.release(current, () => {
					this.requireTakeover();
					if (child.releaseBusy()) refuse('busy');
				}),
				new Promise((_, reject) => { timer = setTimeout(() => reject(new Refusal('timeout')), HANDOFF_MS); })
			]);
			if (!clean || (await this.store.live(sessionId)).open) refuse('not_available');
			return { file: current.file };
		} finally {
			clearTimeout(timer);
			child.releasing = false;
			child.activity.restart();
		}
	}

	forgetInterrupted(sessionId) {
		const next = this.interrupted.filter(row => row.sessionId !== sessionId);
		if (next.length !== this.interrupted.length) {
			this.interrupted = next;
			this.interruptedAt = undefined;
			this.changed();
		}
	}

	scanInterrupted() {
		if (this.interruptedPending) return;
		this.interruptedAt = this.now() + 2000;
		const key = this.configKey;
		this.interruptedPending = this.store.interrupted(this.roots, this.running()).then(rows => {
			if (this.closing || !this.takeover || this.configKey !== key) return;
			// A resume or dismiss may have completed while the scan was doing I/O.
			const running = this.running();
			const next = rows.filter(row => !running.has(row.sessionId) && this.store.marker(row.sessionId));
			if (JSON.stringify(next) !== JSON.stringify(this.interrupted)) {
				this.interrupted = next;
				this.changed();
			}
		}).catch(() => this.log('failure: could not list interrupted sessions')).finally(() => { this.interruptedPending = undefined; });
	}

	// Asks the child which session it runs (a hub `refresh`, or the daemon's own checks). A second question while
	// one is asked waits for the same answer.
	ask(c) {
		c.checkedAt = this.now();
		c.recheckAt = undefined;
		c.following ??= this.follow(c).finally(() => { c.following = undefined; });
		return c.following;
	}

	// The daemon's own checks: same rules as `refresh`; a failed one changes nothing and is tried again later.
	check(c) {
		if (c.registered && !c.stopping && !c.releasing && !c.idleClosing && !c.done) this.ask(c).catch(() => {});
	}

	checkAll() {
		if (!this.closing) for (const c of this.children) this.check(c);
	}

	// After a fork pi runs a new session in the same process. Only the child's own answer is used.
	async follow(c) {
		const current = await c.currentSession();
		if (this.closing || c.stopping || c.done) refuse('session is stopping');
		if (current.sessionId === c.sessionId) {
			if (current.file !== c.file) refuse('pi returned unexpected session identity');
			this.saveFollowed(c);
			return c.sessionId;
		}
		if (this.running().has(current.sessionId) || this.records.some(r => r.sessionId === current.sessionId)) refuse('pi returned an existing session id');
		const known = this.records.find(r => r.sessionId === c.sessionId);
		// The session it ran stays resumable: its file is complete and nothing has it open.
		(c.previous ??= []).push({
			sessionId: c.sessionId,
			file: c.file,
			folder: c.folder,
			name: c.name,
			startedAt: known?.startedAt ?? c.expected?.startedAt ?? c.startedAt,
			lastUsedAt: Math.max(c.startedAt, c.activity.last)
		});
		// The hosted id follows the child at once; a record that cannot be written now is written at the next change.
		Object.assign(c, current);
		c.activity.restart();
		c.unsaved = true;
		c.recheckAt = this.now() + RECHECK_AFTER_CHANGE_MS;
		this.saveFollowed(c);
		this.log('hosted session changed id');
		this.changed();
		return c.sessionId;
	}

	closeIdle(c) {
		const { sessionId, file } = c;
		c.idleClosing = c.release({ sessionId, file }, () => {
			this.refresh();
			if (this.closing || !c.idleDue(this.idleCloseMinutes) || c.sessionId !== sessionId || c.file !== file) refuse('busy');
		}, true).catch(() => c.activity.restart()).finally(() => { c.idleClosing = undefined; });
	}

	sweep() {
		this.refresh();
		const now = this.now();
		if (this.takeover) {
			this.scanFolders();
			this.sweepMoves(now);
			if (now >= (this.interruptedAt ?? 0)) this.scanInterrupted();
		}
		for (const c of this.children) {
			if (!c.idleClosing && c.idleDue(this.idleCloseMinutes)) this.closeIdle(c);
			else if (!c.registered && !c.stopping && now >= c.deadline) c.fail(c.deadlineReason());
			else if (c.registered && (now >= (c.recheckAt ?? Infinity) || now - (c.checkedAt ?? c.startedAt) >= CHECK_EVERY_MS)) this.check(c);
		}
	}

	endSessions() {
		return Promise.all([...this.children].map(c => c.stop()));
	}

	stop() {
		this.closing = true;
		return this.endSessions();
	}
}
