import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostedChild, hostedEnv, RpcLines } from '../../lib/remote-daemon/child.mjs';
import { startHub } from './fake-hub.mjs';

test('hostedEnv: fixed attachment, absolute PATH, no inherited child flags; retain the sandbox temp root', () => {
	const env = {
		PI_RC: '0',
		PI_RC_HOSTED: '0',
		PI_SUBAGENT_CHILD: '1',
		PI_SUBAGENT_OTHER: 'bad',
		PI_SUBAGENTS_TEST_RUNNER: 'bad',
		PI_SUBAGENTS_TEMP_ROOT: '/sandbox',
		PATH: '.:/bin::relative:/usr/bin',
		OTHER: 'keep'
	};
	assert.deepEqual(hostedEnv(env, '/agent'), {
		PI_RC: '1',
		PI_RC_HOSTED: '1',
		PI_SUBAGENTS_TEMP_ROOT: '/sandbox',
		PI_CODING_AGENT_DIR: '/agent',
		PATH: '/bin:/usr/bin',
		OTHER: 'keep'
	});
});

test('RpcLines splits at LF only, supports split UTF-8/CRLF, ignores diagnostics, bounds even unterminated lines', () => {
	const seen = [],
		lines = new RpcLines(r => seen.push(r), 64);
	const msg = { k: '🌲\u2028\u2029' };
	const wire = Buffer.from('diagnostic\n' + JSON.stringify(msg) + '\r\n{}\n');
	for (const byte of wire) lines.push(Buffer.from([byte]));
	assert.deepEqual(seen, [msg, {}]);
	lines.push(Buffer.alloc(64, 65));
	lines.push(Buffer.from('b'));
	assert.equal(lines.buf.length, 0); // don't retain the oversize prefix while waiting for LF
	lines.push(Buffer.from('{}\n' + 'z'.repeat(65) + '\n{"after":true}\n'));
	assert.deepEqual(seen, [msg, {}, { after: true }]);
	assert.ok(lines.buf.length <= 64);
});

test('a child that cannot return get_state rejects start on its deadline and is reaped (short injected deadline)', async t => {
	const root = mkdtempSync(join(tmpdir(), 'pi-rc-stall-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const hub = await startHub();
	t.after(() => hub.stop());
	const dir = join(root, 'agent'),
		sub = join(root, 'sub'),
		pi = join(root, 'stalled-pi');
	mkdirSync(dir);
	mkdirSync(sub);
	writeFileSync(join(dir, 'remote-control.json'), JSON.stringify({ version: 1, hubUrl: hub.url, deviceId: 'd_local', token: 'secret-local-only' }), { mode: 0o600 });
	// Model a session_start handler which never becomes ready. EOF still releases this fixture.
	writeFileSync(pi, '#!/usr/bin/env node\nprocess.stdin.resume();');
	chmodSync(pi, 0o700);
	const c = new HostedChild({
		pi,
		env: hostedEnv({ PATH: process.env.PATH, HOME: root, TMPDIR: root, PI_SUBAGENTS_TEMP_ROOT: sub }, dir),
		cwd: root,
		folder: 'f',
		deadline: Date.now() + 100
	});
	try {
		await assert.rejects(c.ready, /did not become ready/);
		await c.exited;
		assert.ok(c.done);
	} finally {
		await c.stop();
	}
});
