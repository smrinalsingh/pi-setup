import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { Activity, object, pathOK, Refusal, sessionIdOK, stopStages } from './policy.mjs';
import { CLEAR_HOSTED_QUEUE, clearQueueIdOK, queueTexts } from '../remote-control/clear-hosted-queue.ts';
import { answerFits, dialogAnswer, dialogDetails, isDialogMethod } from '../remote-control/dialogs.ts';
import { HOSTED_DIALOG, HOSTED_DIALOG_ACK_MS, hostedDialogExpiry, rpcDialogIdOK } from '../remote-control/hosted-dialog.ts';
import { cleanHubText } from '../remote-control/status.ts';
import { RELEASE_GATE } from '../remote-control/takeover.ts';

export function hostedEnv(env, dir) {
	const out = Object.fromEntries(Object.entries(env).filter(([k]) => k !== 'PI_RC_TAKEOVER' && !k.startsWith('PI_SUBAGENT_') && !k.startsWith('PI_SUBAGENTS_TEST_')));
	return {
		...out,
		PATH: (env.PATH || '').split(':').filter(isAbsolute).join(':'),
		PI_CODING_AGENT_DIR: dir,
		PI_RC: '1',
		PI_RC_HOSTED: '1'
	};
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

// The same check for pi's answer at start and when asked again after a fork.
const sessionAnswerOK = r => r.command === 'get_state' && r.success === true && sessionIdOK(r.data?.sessionId) &&
	pathOK(r.data?.sessionFile) && r.data.sessionFile.endsWith('.jsonl');

export const SESSION_QUERY_MS = 10000;
const RELEASE_GATE_MS = 2000;
// Two 256 KiB dialog answers can each expand to just over 1.5 MiB as JSON with the RPC envelope.
const INPUT_QUEUE_BYTES = 4 * 1024 * 1024;
const INPUT_STALL_MS = 30000;

// Grow geometrically, split on LF bytes (not arbitrary Unicode line breaks), decode only complete lines.
export class RpcLines {
	constructor(handle, limit = 8 * 1024 * 1024) {
		this.handle = handle;
		this.limit = limit;
		this.buf = Buffer.alloc(0);
		this.len = 0;
	}

	push(chunk) {
		let off = 0;
		while (off < chunk.length) {
			const lf = chunk.indexOf(10, off);
			const end = lf < 0 ? chunk.length : lf;
			const n = this.len + end - off;
			if (this.skipping || n > this.limit) {
				if (!this.skipping) this.buf = Buffer.alloc(0);
				this.len = 0;
				this.skipping = lf < 0;
				if (this.skipping) break;
				off = lf + 1;
				continue;
			}
			if (n > this.buf.length) {
				const b = Buffer.allocUnsafe(Math.min(this.limit, Math.max(n, this.buf.length * 2, 4096)));
				this.buf.copy(b, 0, 0, this.len);
				this.buf = b;
			}
			chunk.copy(this.buf, this.len, off, end);
			this.len = n;
			if (lf < 0) break;
			let rec;
			try {
				rec = JSON.parse(utf8.decode(this.buf.subarray(0, n)));
			} catch {/* extensions may write non-RPC diagnostics */}
			this.len = 0;
			off = lf + 1;
			if (object(rec)) this.handle(rec);
		}
	}
}

export class HostedChild {
	constructor({ pi, env, cwd, folder, resume, now = Date.now, idleMs, deadline = now() + 30000 }) {
		this.folder = folder;
		this.expected = resume;
		this.queries = 0;
		this.releaseQueries = 0;
		this.dialogs = new Map();
		this.inputQueue = [];
		this.inputBytes = 0;
		this.startedAt = now();
		this.deadline = deadline;
		this.activity = new Activity(now, idleMs);
		this.ready = new Promise((ok, bad) => {
			this.resolve = ok;
			this.reject = bad;
		});
		this.exited = new Promise(ok => {
			this.finish = ok;
		});
		const args = ['--mode', 'rpc'];
		if (resume) args.push('--session', resume.file);
		const proc = this.proc = spawn(pi, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
		this.timeout = setTimeout(() => this.fail(this.deadlineReason()), deadline - now());
		const lines = new RpcLines(rec => this.record(rec));
		proc.stdout.on('data', chunk => {
			if (!this.stopping) {
				try {
					lines.push(chunk);
				} catch {
					this.fail('invalid pi output');
				}
			}
		});
		proc.on('disconnect', () => {
			for (const id of this.dialogs.keys()) this.finishDialog(id, { cancelled: true });
		});
		proc.on('message', r => {
			if (r?.t === HOSTED_DIALOG) return this.dialogMessage(r);
			if (r?.t !== CLEAR_HOSTED_QUEUE || !clearQueueIdOK(r.id)) return;
			if (this.stopping || this.done || this.queueClear) return this.replyQueueClear(r.id);
			const rpcId = `host-clear-${r.id}`;
			const timer = setTimeout(() => this.finishQueueClear(), 2500);
			this.queueClear = { id: r.id, rpcId, timer };
			this.write({ id: rpcId, type: 'clear_queue' });
		});
		proc.stderr.resume(); // Nothing from either pipe is logged, even on failure.
		proc.stdin.on('error', () => this.fail('pi input closed'));
		proc.stdout.on('error', () => this.fail('pi output closed'));
		proc.stderr.on('error', () => this.fail('pi output closed'));
		proc.once('exit', (code, signal) => this.ended(code === 0 && !signal, signal));
		proc.on('error', () => {
			if (!proc.pid) this.ended(false);
			else this.fail('pi process failed');
		});
		this.write({ id: 'host-state', type: 'get_state' });
	}

	write(msg) {
		if (this.stopping || this.done) return;
		const line = Buffer.from(JSON.stringify(msg) + '\n');
		if (this.inputBytes + line.length > INPUT_QUEUE_BYTES) return this.fail('pi input queue full');
		this.inputBytes += line.length;
		this.inputQueue.push(line);
		if (this.inputQueue.length === 1) this.writeInput();
	}

	writeInput() {
		const line = this.inputQueue[0];
		if (!line) return;
		// Keep one write in flight; its callback signals that this line drained from Node's buffer.
		this.inputTimer = setTimeout(() => this.fail('pi input stalled'), INPUT_STALL_MS);
		this.inputTimer.unref();
		this.proc.stdin.write(line, error => {
			if (this.stopping || this.done) return;
			clearTimeout(this.inputTimer);
			if (error) return this.fail('pi input closed');
			this.inputQueue.shift();
			this.inputBytes -= line.length;
			this.writeInput();
		});
	}

	clearInput() {
		clearTimeout(this.inputTimer);
		this.inputQueue.length = 0;
		this.inputBytes = 0;
	}

	record(r) {
		this.activity.observe(r);
		if (r.type === 'extension_ui_request' && isDialogMethod(r.method)) {
			this.forwardDialog(r);
		} else if (this.queueClear && r.type === 'response' && r.id === this.queueClear.rpcId) {
			this.finishQueueClear(r.command === 'clear_queue' && r.success === true ? queueTexts(r.data) : undefined);
		} else if (!this.sessionId && r.type === 'response' && r.id === 'host-state') {
			const d = r.data;
			if (!sessionAnswerOK(r) ||
				(this.expected && (d.sessionId !== this.expected.sessionId || d.sessionFile !== this.expected.file))) {
				return this.fail('pi returned unexpected session identity');
			}
			this.sessionId = d.sessionId;
			this.file = d.sessionFile;
			this.name = cleanHubText(d.sessionName, 200) || null;
			this.activity.busy = d.isStreaming === true;
			this.activity.compacting = d.isCompacting === true;
			clearTimeout(this.timeout);
			this.resolve();
		} else if (this.query && r.type === 'response' && r.id === this.query.id) {
			if (!sessionAnswerOK(r)) return this.query.settle(new Refusal('pi returned unexpected session identity'));
			this.activity.busy = r.data.isStreaming === true || r.data.pendingMessageCount > 0;
			this.activity.compacting = r.data.isCompacting === true;
			this.query.settle(undefined, { sessionId: r.data.sessionId, file: r.data.sessionFile, name: cleanHubText(r.data.sessionName, 200) || null });
		} else if (r.type === 'session_info_changed') this.name = cleanHubText(r.name, 200) || null;
	}

	forwardDialog(r) {
		const { id } = r;
		if (!rpcDialogIdOK(id)) return this.fail('invalid pi dialog');
		if (!this.sessionId) this.startupDialog = true;
		if (!this.sessionId || !this.proc.connected) {
			this.write({ type: 'extension_ui_response', id, cancelled: true });
			return;
		}
		if (this.dialogs.has(id)) return;
		const dialog = dialogDetails(r);
		if (!dialog) {
			this.sendDialog('fallback', id, { title: cleanHubText(r.title, 200) });
			this.write({ type: 'extension_ui_response', id, cancelled: true });
			return;
		}
		const now = Date.now();
		const ackBy = now + HOSTED_DIALOG_ACK_MS;
		const expiresAt = hostedDialogExpiry(r.timeout, now);
		const pending = { dialog, expiresAt, ackBy, acked: false };
		const expire = () => {
			this.finishDialog(id);
			this.sendDialog('close', id);
		};
		const fallback = () => {
			if (this.dialogs.get(id) !== pending || pending.acked) return;
			this.finishDialog(id, { cancelled: true });
			this.sendDialog('fallback', id, { title: dialog.title });
		};
		pending.timer = setTimeout(expiresAt !== undefined && expiresAt <= ackBy ? expire : fallback,
			Math.min(expiresAt ?? ackBy, ackBy) - now);
		pending.expire = expire;
		pending.fallback = fallback;
		this.dialogs.set(id, pending);
		this.sendDialog('open', id, { dialog, ackBy, expiresAt }, error => { if (error) fallback(); });
	}

	sendDialog(op, id, fields, done = () => {}) {
		if (!this.proc.connected) return done(new Error('pi IPC disconnected'));
		try { this.proc.send({ t: HOSTED_DIALOG, op, id, ...fields }, done); }
		catch (err) { done(err); }
	}

	dialogMessage(r) {
		const pending = this.dialogs.get(r.id);
		if (!pending) return;
		const now = Date.now();
		if (pending.expiresAt !== undefined && now >= pending.expiresAt) return pending.expire();
		if (!pending.acked && now >= pending.ackBy) return pending.fallback();
		if (r.op === 'ack' && !pending.acked) {
			pending.acked = true;
			clearTimeout(pending.timer);
			if (pending.expiresAt !== undefined) pending.timer = setTimeout(pending.expire, pending.expiresAt - now);
		} else if (r.op === 'answer' && pending.acked) {
			const answer = dialogAnswer(r.answer);
			if (answer && answerFits(pending.dialog, answer)) this.finishDialog(r.id, answer);
		}
	}

	finishDialog(id, answer) {
		const pending = this.dialogs.get(id);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.dialogs.delete(id);
		if (answer) this.write({ type: 'extension_ui_response', id, ...answer });
	}

	replyQueueClear(id, queue) {
		if (this.proc.connected) this.proc.send({ t: CLEAR_HOSTED_QUEUE, id, queue }, () => {});
	}

	finishQueueClear(queue) {
		const pending = this.queueClear;
		if (!pending) return;
		clearTimeout(pending.timer);
		this.queueClear = undefined;
		this.replyQueueClear(pending.id, queue);
	}

	// Ask pi which session it runs now. Only reads the answer; the caller decides what changes.
	// Each question has its own RPC id, so a late answer to one that timed out is ignored.
	currentSession(ms = SESSION_QUERY_MS) {
		return new Promise((ok, bad) => {
			if (this.stopping || this.done) return bad(new Refusal('session is stopping'));
			if (this.query) return bad(new Refusal('session is already being checked'));
			const id = `host-state-${++this.queries}`;
			const timer = setTimeout(() => settle(new Refusal('pi did not report its session in time')), ms);
			const settle = (error, value) => {
				clearTimeout(timer);
				this.query = undefined;
				if (error) bad(error);
				else ok(value);
			};
			this.query = { id, settle };
			this.write({ id, type: 'get_state' });
		});
	}

	deadlineReason() {
		return this.startupDialog ? 'an extension asked a question while starting' : 'pi did not become ready within 30 seconds';
	}

	fail(reason) {
		if (this.stopping) return;
		this.failure ??= reason;
		this.reject(new Refusal(reason));
		this.stop();
	}

	beginStop() {
		this.stopping = true;
		this.clearInput();
		this.reject(new Refusal('pi was stopped before ready'));
		this.query?.settle(new Refusal('session is stopping'));
		this.finishQueueClear();
		for (const id of this.dialogs.keys()) this.finishDialog(id);
		clearTimeout(this.timeout);
	}

	// Only the child can check idle and close admission in the same event-loop turn.
	async release({ sessionId, file }, check) {
		const proc = this.proc;
		if (this.stopping || this.done || !proc.connected) throw new Refusal('not_available');
		const reqId = ++this.releaseQueries;
		try {
			await new Promise((resolve, reject) => {
				const finish = error => {
					clearTimeout(timer);
					proc.off('message', reply);
					proc.off('disconnect', unavailable);
					if (error) reject(new Refusal(error));
					else resolve();
				};
				const unavailable = () => finish('not_available');
				const reply = r => {
					if (r?.t !== RELEASE_GATE || r.reqId !== reqId) return;
					finish(r.ok === true ? undefined : r.error === 'busy' ? 'busy' : 'not_available');
				};
				const timer = setTimeout(unavailable, RELEASE_GATE_MS);
				proc.on('message', reply);
				proc.once('disconnect', unavailable);
				proc.send({ t: RELEASE_GATE, reqId, sessionId, file }, error => { if (error) unavailable(); });
			});
			check();
			if (this.stopping || this.done) throw new Refusal('not_available');
		} catch (err) {
			// FIFO on this pipe: even a late acknowledgment cannot leave the child frozen.
			if (proc.connected) proc.send({ t: RELEASE_GATE, reqId, cancel: true }, () => {});
			throw err;
		}
		// /rc take is not End session: only send EOF, even if exit takes longer than expected.
		this.beginStop();
		proc.stdin.end();
		return this.exited;
	}

	stop() {
		if (!this.cancelStages && !this.done) {
			const sendEof = !this.stopping;
			this.beginStop();
			this.cancelStages = stopStages(() => { if (sendEof) this.proc.stdin.end(); }, sig => {
				if (!this.done && this.proc.kill(sig) && sig === 'SIGKILL') this.sentKill = true;
			});
		}
		return this.exited;
	}

	ended(clean, signal) {
		if (this.done) return;
		this.done = true;
		this.clearInput();
		this.killed = signal === 'SIGKILL' && this.sentKill === true;
		clearTimeout(this.timeout);
		this.cancelStages?.();
		this.reject(new Refusal('pi exited before ready'));
		this.query?.settle(new Refusal('session is stopping'));
		this.finishQueueClear();
		for (const id of this.dialogs.keys()) this.finishDialog(id);
		this.proc.stdin.destroy();
		this.proc.stdout.destroy();
		this.proc.stderr.destroy();
		this.finish(clean);
	}
}
