import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { installedVersion, staleDaemonWarning, statusWriter } from '../../lib/remote-daemon/status.mjs';

test('/rc status stale-daemon line is additive; setup-check warns once for the live version mismatch', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'rc-daemon-status-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const old = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old; });
	// Exercise both displayed repair commands from a checkout path with shell metacharacters.
	const checkout = join(dir, "checkout's $name"), repo = resolve(import.meta.dirname, '../..');
	mkdirSync(join(checkout, 'extensions'), { recursive: true });
	symlinkSync(join(repo, 'lib'), join(checkout, 'lib'));
	const ext = join(checkout, 'extensions/setup-check.ts');
	copyFileSync(join(repo, 'extensions/setup-check.ts'), ext);
	const { default: setupCheck } = await import(pathToFileURL(ext).href);
	let start: Function, command: Function;
	setupCheck({ on: (event, fn) => { assert.equal(event, 'session_start'); start = fn; }, registerCommand: (_name, cmd) => { command = cmd.handler; } } as any);
	const notifications: string[] = [];
	const ctx = { ui: { notify: (text: string) => notifications.push(text) } };
	assert.equal(staleDaemonWarning(dir), undefined);
	statusWriter(dir, installedVersion())('connected', []);
	assert.equal(staleDaemonWarning(dir), undefined);
	statusWriter(dir, '0.5.0')('connected', []);
	const line = staleDaemonWarning(dir);
	assert.match(line, /^Daemon version: running 0.5.0, installed 0.21.1 — run pi-rc restart[^\n]*$/);
	await start!(undefined, ctx); await start!(undefined, ctx);
	assert.deepEqual(notifications.filter(s => s.includes('pi-rc restart')), [line]);
	await command!(undefined, ctx);
	const quoted = `node '${join(checkout, 'bootstrap.mjs').replaceAll("'", "'\\''")}'`;
	assert.equal(notifications.filter(s => s.includes(quoted)).length, 3);
});
