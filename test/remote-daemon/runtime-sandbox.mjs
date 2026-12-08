import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { saveDaemonConfig } from '../../lib/remote-daemon/storage.mjs';
import { sandbox } from './service-sandbox.mjs';

// RPC body for refresh: starts as `first` (or the resumed file) and answers each later get_state with the
// next entry of `answers`: 'silent' (never answers), {fork:id} (switched to a new session with that id and
// a header file), {same:true} (unchanged), or {data, success} sent as they are. Logs each question to
// $HOME/asked.
export const forkingPi = answers => `
	const file = process.argv[5] || join(process.cwd(), 'first.jsonl');
	const id = file.split('/').at(-1).slice(0, -6);
	if (!process.argv[5]) writeFileSync(file, JSON.stringify({ type: 'session', id, cwd: process.cwd() }) + '\\n');
	state(id, file);
	const answers = ${JSON.stringify(answers)};
	let buf = '', asked = 0;
	process.stdin.on('data', b => {
		buf += b;
		for (let i; (i = buf.indexOf('\\n')) >= 0; buf = buf.slice(i + 1)) {
			const m = JSON.parse(buf.slice(0, i));
			if (m.type !== 'get_state' || m.id === 'host-state') continue;
			writeFileSync(join(process.env.HOME, 'asked'), m.id + '\\n', { flag: 'a' });
			const a = answers[Math.min(asked++, answers.length - 1)];
			if (a === 'silent') continue;
			const forked = a.fork && join(process.cwd(), a.fork + '.jsonl');
			if (forked) writeFileSync(forked, JSON.stringify({ type: 'session', id: a.fork, cwd: process.cwd() }) + '\\n');
			const data = forked ? { sessionId: a.fork, sessionFile: forked } : a.same ? { sessionId: id, sessionFile: file } : a.data;
			console.log(JSON.stringify({ type: 'response', id: m.id, command: 'get_state', success: a.success ?? true, ...(data ? { data } : {}) }));
		}
	});
`;

// A fast local RPC process. The ordinary fixture persists only the session header; tests that
// exercise stalled or inconsistent state provide their own RPC body instead.
export function runtimeSandbox(t, rpc = `
	const file = process.argv[5] || join(process.cwd(), randomUUID() + '.jsonl');
	const id = file.split('/').at(-1).slice(0, -6);
	if (!process.argv[5]) writeFileSync(file, JSON.stringify({ type: 'session', id, cwd: process.cwd() }) + '\\n');
	state(id, file);
`) {
	const s = sandbox(t);
	const pi = join(s.bin, 'pi');
	rmSync(pi);
	writeFileSync(pi, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
if (process.argv[2] === '--version') { console.log('test-pi'); process.exit(0); }
const state = (sessionId, sessionFile) => console.log(JSON.stringify({type:'response', id:'host-state', command:'get_state', success:true, data:{sessionId, sessionFile}}));
writeFileSync(join(process.env.HOME, 'pids'), process.pid + '\\n', {flag:'a'});
process.stdin.resume();
${rpc}`, { mode: 0o700 });
	saveDaemonConfig(s.dir, { version: 1, capacity: 4, folders: [s.folder] });
	return s;
}
