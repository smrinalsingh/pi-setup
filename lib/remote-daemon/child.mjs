import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { Activity, object, pathOK, Refusal, sessionIdOK, stopStages } from './policy.mjs';
import { CLEAR_HOSTED_QUEUE, clearQueueIdOK, queueTexts } from '../remote-control/clear-hosted-queue.ts';
import { answerFits, dialogAnswer, dialogDetails, isDialogMethod } from '../remote-control/dialogs.ts';
import { HOSTED_DIALOG, HOSTED_DIALOG_ACK_MS, hostedDialogExpiry, rpcDialogIdOK } from '../remote-control/hosted-dialog.ts';
import { HOSTED_ACTIVITY, HOSTED_HOLDS, SUBAGENT_HOLDS_UNAVAILABLE } from '../remote-control/hosted-holds.ts';
import { HOSTED_PROMPT } from '../remote-control/remote-prompt.ts';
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
const CONTROL_QUEUE_BYTES = 4 * 1024 * 1024;
// Prompts have their own budget so they cannot crowd out dialog answers and state queries.
const PROMPT_QUEUE_BYTES = 16 * 1024 * 1024;
const INPUT_STALL_MS = 30000;
const PROMPT_IDLE_MS = 120000;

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
	constructor({ pi, env, cwd, folder, resume, now = Date.now, idleNow, onSubagentHoldsUnavailable, deadline = now() + 30000 }) {
		this.folder = folder;
		this.expected = resume;
		this.queries = 0;
		this.releaseQueries = 0;
		this.promptQueries = 0;
		this.promptAdmissions = new Map();
		this.pendingPrompts = new Map();
		this.latePromptDispositions = new Map();
		this.dialogs = new Map();
		this.inputQueue = [];
		this.controlBytes = 0;
		this.promptBytes = 0;
		this.startedAt = now();
		this.deadline = deadline;
		this.activity = new Activity(now, idleNow);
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
			this.clearPromptAdmissions();
			for (const id of this.dialogs.keys()) this.finishDialog(id, { cancelled: true });
		});
		proc.on('message', r => {
			if (r?.t === HOSTED_DIALOG) return this.dialogMessage(r);
			if (r?.t === HOSTED_HOLDS) {
				this.activity.reportHolds(r);
				return this.updatePromptHolds();
			}
			if (r?.t === HOSTED_ACTIVITY) return this.activity.used();
			if (r?.t === HOSTED_PROMPT) return this.promptMessage(r);
			if (r?.t === SUBAGENT_HOLDS_UNAVAILABLE) return onSubagentHoldsUnavailable?.();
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
		if (this.controlBytes + line.length > CONTROL_QUEUE_BYTES) return this.fail('pi input queue full');
		this.controlBytes += line.length;
		this.enqueueInput({ line });
	}

	enqueueInput(input) {
		this.inputQueue.push(input);
		if (this.inputQueue.length === 1) this.writeInput();
	}

	writeInput() {
		const input = this.inputQueue[0];
		if (!input) return;
		const { line, prompt } = input;
		if (prompt) {
			prompt.dispatched = true;
			this.updatePromptHolds();
		}
		// Keep one write in flight; its callback signals that this line drained from Node's buffer.
		this.inputTimer = setTimeout(() => this.fail('pi input stalled'), INPUT_STALL_MS);
		this.inputTimer.unref();
		this.proc.stdin.write(line, error => {
			if (this.stopping || this.done) return;
			clearTimeout(this.inputTimer);
			if (error) return this.fail('pi input closed');
			this.inputQueue.shift();
			if (prompt) this.promptBytes -= line.length;
			else this.controlBytes -= line.length;
			this.writeInput();
		});
	}

	clearInput() {
		clearTimeout(this.inputTimer);
		this.inputQueue.length = 0;
		this.controlBytes = 0;
		this.promptBytes = 0;
		this.promptAdmissions.clear();
		this.pendingPrompts.clear();
		this.latePromptDispositions.clear();
	}

	clearPromptAdmissions() {
		for (const id of this.promptAdmissions.keys()) this.discardPrompt(id);
	}

	promptMessage(r) {
		if (!this.proc.connected) return;
		if (r.op === 'hello') {
			this.clearPromptAdmissions(); // The extension may have reloaded before dispatching a prompt.
			// The new extension instance can reuse IPC ids. Keep the holds, not their old callbacks.
			this.latePromptDispositions.clear();
			for (const prompt of this.pendingPrompts.values()) prompt.observeDisposition = false;
			return this.proc.send({ t: HOSTED_PROMPT, op: 'ready' }, () => {});
		}
		if (!Number.isSafeInteger(r.id)) return;
		if (r.op === 'dispatch') return this.dispatchPrompt(r.id);
		if (r.op === 'discard') return this.discardPrompt(r.id);
		if (r.op !== 'submit') return;
		const error = this.admitPrompt(r);
		this.proc.send({ t: HOSTED_PROMPT, op: 'reply', id: r.id, error }, () => {});
	}

	admitPrompt({ id: requestId, message, images, streamingBehavior, observeDisposition }) {
		if (this.stopping || this.done) return 'session is closing';
		if (typeof message !== 'string' || this.promptAdmissions.has(requestId)) return 'invalid prompt';
		const id = `host-prompt-${++this.promptQueries}`;
		const json = JSON.stringify({ id, type: 'prompt', message, images, streamingBehavior }) + '\n';
		const bytes = Buffer.byteLength(json);
		if (bytes > PROMPT_QUEUE_BYTES) return 'prompt is too large';
		if (this.promptBytes + bytes > PROMPT_QUEUE_BYTES) return 'prompt queue is full';
		const prompt = { id, requestId, observeDisposition, dispatched: false, idleSince: undefined };
		this.pendingPrompts.set(id, prompt);
		this.promptBytes += bytes;
		this.promptAdmissions.set(requestId, { line: Buffer.from(json), prompt });
	}

	discardPrompt(requestId) {
		const input = this.promptAdmissions.get(requestId);
		if (!input) return;
		this.promptAdmissions.delete(requestId);
		this.pendingPrompts.delete(input.prompt.id);
		this.promptBytes -= input.line.length;
		this.activity.restart();
	}

	dispatchPrompt(requestId) {
		const input = this.promptAdmissions.get(requestId);
		if (!input) return;
		this.promptAdmissions.delete(requestId);
		this.enqueueInput(input);
	}

	updatePromptHolds() {
		if (!this.pendingPrompts.size) return;
		const a = this.activity;
		const idle = a.holds?.busy === false && !a.busy && !a.compacting && !a.queued;
		const now = a.idleNow();
		for (const [id, p] of this.pendingPrompts) {
			if (!p.dispatched) continue;
			if (!idle) p.idleSince = undefined;
			else if (now - (p.idleSince ??= now) >= PROMPT_IDLE_MS) {
				// Pi can defer a prompt during agent_settled, then fail preflight without an RPC reply.
				this.releasePromptHold(id, p);
				a.restart();
			}
		}
	}

	releasePromptHold(id, prompt) {
		this.pendingPrompts.delete(id);
		if (prompt.observeDisposition) this.latePromptDispositions.set(id, prompt);
	}

	finishPrompt(id, discarded = false) {
		const prompt = this.pendingPrompts.get(id) ?? this.latePromptDispositions.get(id);
		if (!prompt) return false;
		this.pendingPrompts.delete(id);
		this.latePromptDispositions.delete(id);
		if (prompt.observeDisposition && this.proc.connected) {
			this.proc.send({ t: HOSTED_PROMPT, op: 'disposition', id: prompt.requestId, ...(discarded && { error: 'discarded' }) }, () => {});
		}
		return true;
	}

	observePrompt(r) {
		if (r.type === 'response' && r.command === 'prompt' &&
			(r.success === false || r.success === true && ['started', 'queued', 'handled'].includes(r.data?.disposition)) &&
			this.finishPrompt(r.id, r.success === false || r.data?.disposition === 'handled')) {
			if (r.success && r.data.disposition === 'started') this.promptStarted = true;
			this.activity.restart();
		} else if (r.type === 'agent_start') {
			// A start without a disposition can cover one dispatched prompt. A start already
			// accounted for by a reply must not release a different prompt still in preflight.
			if (!this.promptStarted) {
				for (const [id, p] of this.pendingPrompts) {
					if (!p.dispatched) continue;
					this.releasePromptHold(id, p);
					break;
				}
			}
			this.promptStarted = false;
		}
	}

	record(r) {
		this.activity.observe(r);
		this.observePrompt(r);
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
			this.activity.observeState(d);
			clearTimeout(this.timeout);
			this.resolve();
		} else if (this.query && r.type === 'response' && r.id === this.query.id) {
			if (!sessionAnswerOK(r)) return this.query.settle(new Refusal('pi returned unexpected session identity'));
			this.activity.observeState(r.data);
			this.query.settle(undefined, { sessionId: r.data.sessionId, file: r.data.sessionFile, name: cleanHubText(r.data.sessionName, 200) || null });
		} else if (r.type === 'session_info_changed') this.name = cleanHubText(r.name, 200) || null;
		this.updatePromptHolds();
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
		this.activity.restart();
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

	releaseBusy() {
		this.updatePromptHolds();
		return this.activity.busy || this.activity.compacting || this.activity.queued || this.pendingPrompts.size > 0;
	}

	idleDue(minutes) {
		this.updatePromptHolds();
		return this.registered && !this.stopping && !this.done && !this.releasing && !this.following && this.proc.connected &&
			!this.dialogs.size && !this.inputQueue.length && !this.pendingPrompts.size && this.activity.expired(minutes);
	}

	releaseReceipt(request) {
		const proc = this.proc;
		return new Promise((resolve, reject) => {
			const finish = error => {
				clearTimeout(timer);
				proc.off('message', reply);
				proc.off('disconnect', unavailable);
				if (error) reject(new Refusal(error));
				else resolve();
			};
			const unavailable = () => finish('not_available');
			const reply = r => {
				if (r?.t !== RELEASE_GATE || r.reqId !== request.reqId || r.commit !== request.commit) return;
				finish(r.ok === true ? undefined : r.error === 'busy' ? 'busy' : 'not_available');
			};
			const timer = setTimeout(unavailable, RELEASE_GATE_MS);
			proc.on('message', reply);
			proc.once('disconnect', unavailable);
			proc.send(request, error => { if (error) unavailable(); });
		});
	}

	// Only the child can check idle and close admission in the same event-loop turn.
	async release({ sessionId, file }, check, idle = false) {
		const proc = this.proc;
		if (this.stopping || this.done || !proc.connected) throw new Refusal('not_available');
		const reqId = ++this.releaseQueries;
		const request = { t: RELEASE_GATE, reqId, sessionId, file, ...(idle ? { idle: true } : {}) };
		try {
			await this.releaseReceipt(request);
			check();
			if (this.stopping || this.done) throw new Refusal('not_available');
			if (idle) {
				await this.releaseReceipt({ ...request, commit: true });
				check();
			}
		} catch (err) {
			// FIFO on this pipe: even a late acknowledgment cannot leave the child frozen.
			if (proc.connected) proc.send({ t: RELEASE_GATE, reqId, cancel: true }, () => {});
			throw err;
		}
		if (idle) {
			this.closedWhenIdle = true;
			return this.stop();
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
