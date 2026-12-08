import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chownSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { listenLocal, livePath, markerDirectory, markerPath, privateDirectory } from '../../lib/remote-control/takeover-local.mjs';
import { TakeoverStore, realFolders, CURSOR_TTL } from '../../lib/remote-daemon/takeover-store.mjs';

export const DAY = 86400000;
const stamp = Date.UTC(2026, 2, 20);

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), 'takeover-store-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, 'foo'), child = join(root, 'work'), outside = join(dir, 'foo2');
	for (const folder of [root, child, outside, join(dir, 'sessions', '--cwd--')]) mkdirSync(folder, { recursive: true });
	const folders = new Map([['outer', { path: root }], ['inner', { path: child }]]);
	let now = stamp;
	const env = { XDG_RUNTIME_DIR: dir };
	const store = new TakeoverStore(dir, { env, now: () => now, home: dir });
	const options = { cwd: child, mtime: stamp - 1000 };
	const write = (id, extras) => writeSession(dir, id, { ...options, ...extras });
	return { dir, env, root, child, outside, folders, store, write, advance: ms => { now += ms; } };
}

export function writeSession(dir, id, { cwd, mtime = stamp, bucket = '--cwd--', body = [], header = {}, raw, name } = {}) {
	const folder = join(dir, 'sessions', bucket);
	mkdirSync(folder, { recursive: true });
	const file = join(folder, `2026-03-20_${id}.jsonl`);
	const h = { type: 'session', version: 3, id, timestamp: new Date(stamp).toISOString(), cwd, ...header };
	writeFileSync(file, raw ?? [h, ...body, ...(name ? [{ type: 'session_info', name }] : [])].map(v => JSON.stringify(v)).join('\n') + '\n');
	utimesSync(file, new Date(mtime), new Date(mtime));
	return file;
}

const message = (content, role = 'user') => ({ type: 'message', message: { role, content } });

async function live(f, id) {
	const path = livePath(id, f.env);
	privateDirectory(join(f.dir, 'pi-rc'));
	privateDirectory(join(f.dir, 'pi-rc/live'));
	return listenLocal(path, undefined, { greeting: { v: 1, pid: process.pid, mode: 'tui', sessionId: id, file: 'local' } });
}

test('TakeoverStore eligibility uses the exact real cwd, not the filename bucket or a text prefix', async t => {
	const f = fixture(t);
	symlinkSync(f.child, join(f.dir, 'elsewhere'));
	symlinkSync(f.outside, join(f.root, 'link'));
	symlinkSync(f.root, join(f.dir, 'alias'));
	f.folders.set('alias', { path: join(f.dir, 'alias') });
	f.write('inside');
	f.write('prefix', { cwd: f.outside });
	f.write('dotdot', { cwd: f.child + '/../../foo2' });
	f.write('symlink-out', { cwd: join(f.root, 'link') });
	f.write('symlink-in', { cwd: join(f.dir, 'elsewhere') });
	f.write('missing', { cwd: join(f.root, 'missing') });
	f.write('cwd-file', { cwd: f.write('file-for-cwd') });
	const roots = await realFolders(f.folders);
	assert.deepEqual(roots.map(f => f.id), ['outer', 'inner'], 'configured paths cannot resolve through an alias');
	for (const id of ['inside', 'symlink-in']) {
		const found = await f.store.resolve(id, roots);
		assert.equal(found.cwd, f.child);
		assert.equal(found.folder, 'inner');
	}
	for (const id of ['prefix', 'dotdot', 'symlink-out', 'missing', 'cwd-file']) assert.equal(await f.store.resolve(id, roots), undefined, id);
});

test('TakeoverStore rejects bad headers, duplicate ids, wrong names, custom stores and links', async t => {
	const f = fixture(t);
	const good = f.write('good');
	f.write('dup'); f.write('dup', { bucket: '--other--', cwd: f.outside });
	f.write('bad', { raw: '{\n' });
	f.write('wrong', { header: { id: 'not-wrong' } });
	f.write('bad-time', { header: { timestamp: 'not a timestamp' } });
	writeFileSync(join(f.dir, 'custom_terminal.jsonl'), '{"type":"session"}\n');
	symlinkSync(good, join(f.dir, 'sessions/--cwd--/link_link.jsonl'));
	const hard = f.write('hard');
	linkSync(hard, join(f.dir, 'hardlink'));
	mkdirSync(join(f.dir, 'not-a-bucket'));
	symlinkSync(join(f.dir, 'not-a-bucket'), join(f.dir, 'sessions/link-bucket'));
	const roots = await realFolders(f.folders);
	assert.ok(await f.store.resolve('good', roots));
	for (const id of ['dup', 'bad', 'wrong', 'bad-time', 'not-wrong', 'link', 'hard', 'terminal', '../good']) {
		assert.equal(await f.store.resolve(id, roots), undefined, id);
	}
});

test('TakeoverStore checks session file owner', { skip: process.getuid() !== 0 && 'changing a file to another owner requires root' }, async t => {
	const f = fixture(t);
	chownSync(f.write('other-owner'), 65534, 65534);
	assert.equal(await f.store.resolve('other-owner', await realFolders(f.folders)), undefined);
});

test('recent includes old sessions in bounded pages with one-connection cursors and current live/hosted booleans', async t => {
	const f = fixture(t);
	for (let i = 0; i < 66; i++) f.write(`row-${String(i).padStart(2, '0')}`, { mtime: stamp - i * 1000 });
	f.write('old', { mtime: stamp - 30 * DAY - 1 });
	f.write('thirty', { mtime: stamp - 30 * DAY });
	const close = await live(f, 'row-00');
	t.after(close);
	const pages = {}, hosted = () => new Set(['row-00']);
	const catalogue = await f.store.catalogue(f.folders);
	const first = await f.store.recent(undefined, pages, catalogue, hosted);
	assert.equal(first.partial, false);
	assert.equal(first.sessions.length, 64);
	assert.match(first.next, /^[a-f0-9]{32}$/);
	assert.deepEqual(first.sessions[0], {
		sessionId: 'row-00', name: null, preview: null, cwd: '~/foo/work', startedAt: stamp, lastUsedAt: stamp, open: true, hosted: true
	});
	assert.deepEqual(first.sessions[1], { ...first.sessions[0], sessionId: 'row-01', lastUsedAt: stamp - 1000, open: false, hosted: false });
	const next = await f.store.recent(first.next, pages, catalogue, hosted);
	assert.deepEqual(next.sessions.map(s => s.sessionId), ['row-64', 'row-65', 'thirty', 'old']);
	assert.equal(next.next, null);
	await assert.rejects(f.store.recent(first.next, {}, catalogue, hosted), /not_available/);
	f.advance(CURSOR_TTL);
	await assert.rejects(f.store.recent(first.next, pages, catalogue, hosted), /not_available/);
});

test('recent reads preview only from the head and latest name only from the tail', async t => {
	const f = fixture(t);
	const long = message('x'.repeat(65000), 'assistant');
	f.write('normal', { name: 'latest\u202e', body: [message([{ type: 'text', text: 'p'.repeat(250) }, { type: 'image', data: 'secret' }]),
		{ type: 'session_info', name: 'older' }, long, long] });
	f.write('beyond-head', { body: [{ type: 'session_info', name: 'old' }, long, long, message('outside preview range')] });
	f.write('cleared', { body: [{ type: 'session_info', name: 'old' }, { type: 'session_info' }] });
	const { sessions } = await f.store.recent(undefined, {}, await f.store.catalogue(f.folders), () => new Set());
	const byId = Object.fromEntries(sessions.map(s => [s.sessionId, s]));
	assert.equal(byId.normal.name, 'latest');
	assert.equal(byId.normal.preview, 'p'.repeat(140));
	assert.equal(byId['beyond-head'].name, null);
	assert.equal(byId['beyond-head'].preview, null);
	assert.equal(byId.cleared.name, null);
});

test('recent limits the snapshot to 1000, each page to 64 rows and the serialized reply to 128 KiB', async t => {
	const f = fixture(t);
	const path = join(f.child, '高'.repeat(80), '高'.repeat(80), '高'.repeat(80), '高'.repeat(80), '高'.repeat(80), '高'.repeat(80), '高'.repeat(80));
	mkdirSync(path, { recursive: true });
	for (let i = 0; i < 1005; i++) f.write(`many-${i}`, {
		mtime: stamp - i, cwd: path, name: '名'.repeat(200), body: [message('答'.repeat(140))]
	});
	let cursor, count = 0;
	const pages = {}, catalogue = await f.store.catalogue(f.folders);
	do {
		const data = await f.store.recent(cursor, pages, catalogue, () => new Set());
		assert.equal(data.partial, false);
		assert.ok(data.sessions.length && data.sessions.length <= 64);
		assert.ok(Buffer.byteLength(JSON.stringify({ t: 'reply', reqId: 'a'.repeat(128), ok: true, data })) <= 128 * 1024);
		count += data.sessions.length;
		cursor = data.next;
	} while (cursor);
	assert.equal(count, 1000);
});

test('recent reports partial when the 10,000-file scan cap is reached', async t => {
	const f = fixture(t);
	for (let i = 0; i < 10001; i++) writeFileSync(join(f.dir, 'sessions/--cwd--', `bad-${i}.jsonl`), '');
	const catalogue = await f.store.catalogue(f.folders);
	const r = await f.store.recent(undefined, {}, catalogue, () => new Set());
	assert.equal(r.partial, true);
	assert.deepEqual(r.sessions, []);
	assert.deepEqual(await f.store.search('anything', catalogue, () => new Set()), { sessions: [], partial: true });
});

test('TakeoverStore discovers exact cwd folders, keeps root ids and empty roots, and ignores invalid cwd', async t => {
	const f = fixture(t), nested = join(f.child, 'nested'), alias = join(f.root, 'alias');
	mkdirSync(nested);
	symlinkSync(nested, alias);
	f.folders.set('home', { path: f.dir });
	f.write('root-row', { cwd: f.root, mtime: stamp - 2000 });
	f.write('nested-old', { cwd: nested, mtime: stamp - 200 * DAY });
	f.write('nested-alias', { cwd: alias, mtime: stamp });
	f.write('missing', { cwd: join(f.root, 'missing') });
	f.write('outside', { cwd: '/etc' });
	const nestedId = 'd' + createHash('sha256').update(nested).digest('hex').slice(0, 16);
	const view = await f.store.catalogue(f.folders);
	assert.deepEqual([...view.folders.values()].map(f => f.publicFolder), [
		{ id: nestedId, name: 'nested', path: '~/foo/work/nested', sessions: 2, lastUsedAt: stamp },
		{ id: 'outer', name: 'foo', path: '~/foo', root: true, sessions: 1, lastUsedAt: stamp - 2000 },
		{ id: 'home', name: '~', path: '~', root: true, sessions: 0, lastUsedAt: 0 },
		{ id: 'inner', name: 'work', path: '~/foo/work', root: true, sessions: 0, lastUsedAt: 0 }
	]);
	assert.equal(view.foldersOmitted, 0);
	assert.deepEqual(view.rows.map(row => row.sessionId), ['nested-alias', 'root-row', 'nested-old']);
	assert.equal((await new TakeoverStore(f.dir, { home: f.dir }).catalogue(f.folders)).folders.get(nestedId).path, nested);
	assert.equal((await f.store.resolve('nested-alias', await realFolders(f.folders))).folder, nestedId);
});

test('TakeoverStore defers preview and tail details for long files outside the roots', async t => {
	const f = fixture(t);
	const long = message('x'.repeat(65000), 'assistant');
	const outside = Array.from({ length: 24 }, (_, i) => f.write(`outside-${i}`, {
		cwd: f.outside, name: 'tail name', body: [message('head preview'), long, long, long]
	}));
	f.write('inside', { name: 'included' });
	const view = await f.store.catalogue(f.folders);
	assert.deepEqual(view.rows.map(r => r.name), ['included']);
	for (const file of outside) {
		const record = f.store.catalogueRecords.get(file);
		assert.equal(record.headerCwd, f.outside);
		assert.equal(Object.hasOwn(record, 'name'), false);
		assert.equal(Object.hasOwn(record, 'preview'), false);
	}
	f.folders.set('added', { path: f.outside });
	const refreshed = await f.store.catalogue(f.folders);
	assert.equal(refreshed.byFolder.get('added').length, outside.length);
	assert.ok(refreshed.byFolder.get('added').every(r => r.name === 'tail name' && r.preview === 'head preview'));
});

test('TakeoverStore advertises the 128 newest folders and counts all omitted folders', async t => {
	const f = fixture(t);
	for (let i = 0; i < 130; i++) {
		const cwd = join(f.root, `folder-${i}`);
		mkdirSync(cwd);
		f.write(`row-${i}`, { cwd, mtime: stamp - i * 1000 });
	}
	const view = await f.store.catalogue(f.folders);
	assert.equal(view.folders.size, 128);
	assert.equal(view.foldersOmitted, 4, 'two configured empty roots count towards the full list');
	assert.deepEqual([...view.folders.values()].map(f => f.publicFolder.name), Array.from({ length: 128 }, (_, i) => `folder-${i}`));
	assert.deepEqual((await f.store.search('row-129', view, () => new Set())).sessions.map(r => r.sessionId), ['row-129']);
});

test('folder_sessions pages an exact folder, with stable total and a folder- and connection-bound cursor', async t => {
	const f = fixture(t), hosted = () => new Set(['row-00']), pages = {};
	for (let i = 0; i < 53; i++) f.write(`row-${String(i).padStart(2, '0')}`, { mtime: stamp - i * 1000 });
	f.write('outside-folder', { cwd: f.root, mtime: stamp });
	const view = await f.store.catalogue(f.folders);
	const page = (cursor, changes) => f.store.folderSessions({ folder: 'inner', limit: 50, cursor, ...changes }, pages, view, hosted);
	const close = await live(f, 'row-00');
	t.after(close);
	const first = await page();
	assert.equal(first.sessions.length, 50);
	assert.deepEqual(first.sessions[0], { sessionId: 'row-00', name: null, preview: null, cwd: '~/foo/work', startedAt: stamp,
		lastUsedAt: stamp, open: true, hosted: true, folder: 'inner' });
	assert.ok(first.sessions.every(r => r.folder === 'inner'));
	assert.equal(first.total, 53);
	assert.match(first.next, /^[a-f0-9]{32}$/);
	await assert.rejects(page(first.next, { folder: 'outer' }), /not_available/);
	await assert.rejects(f.store.recent(first.next, pages, view, hosted), /not_available/);
	await assert.rejects(f.store.folderSessions({ folder: 'inner', limit: 1, cursor: first.next }, {}, view, hosted), /not_available/);
	f.write('after-snapshot', { mtime: stamp + 1000 });
	const next = await f.store.folderSessions({ folder: 'inner', limit: 50, cursor: first.next }, pages, await f.store.catalogue(f.folders), hosted);
	assert.deepEqual(next.sessions.map(r => r.sessionId), ['row-50', 'row-51', 'row-52']);
	assert.equal(next.total, 53);
	assert.equal(next.next, null);
	f.advance(CURSOR_TTL);
	await assert.rejects(page(first.next), /not_available/);
});

test('folder_sessions gives a fresh 120 seconds to each first-page or continuation cursor', async t => {
	const f = fixture(t), pages = {};
	for (const id of ['a', 'b', 'c']) f.write(id);
	const view = await f.store.catalogue(f.folders);
	const page = cursor => f.store.folderSessions({ folder: 'inner', limit: 1, cursor }, pages, view, () => new Set());
	const first = await page();
	f.advance(59000);
	const second = await page();
	assert.notEqual(second.next, first.next);
	f.advance(60000);
	const late = await page(first.next);
	assert.equal(late.sessions[0].sessionId, 'b');
	f.advance(2000);
	await assert.rejects(page(first.next), /not_available/);
	assert.equal((await page(second.next)).sessions[0].sessionId, 'b');
	f.advance(58000);
	await assert.rejects(page(second.next), /not_available/);
	const last = await page(late.next);
	assert.equal(last.sessions[0].sessionId, 'c');
	assert.equal(last.total, 3);
	assert.equal(last.next, null);
	f.advance(60000);
	await assert.rejects(page(late.next), /not_available/);
});

test('search matches plain Unicode case-insensitive substrings of cached name, preview, display cwd and id, newest first', async t => {
	const f = fixture(t), file = f.write('row-id.X', { name: 'MixED name ΟΣ', body: [message('A literal [FuZz] (a.*)\\')] });
	for (let i = 0; i < 52; i++) f.write(`match-${i}`, { name: 'search rows', mtime: stamp - i });
	f.write('only-assistant', { body: [message('name you must not match', 'assistant')] });
	const view = await f.store.catalogue(f.folders);
	// A keystroke must not reopen the transcripts. These sequences are sampled when the cache is built.
	rmSync(file);
	const search = q => f.store.search(q, view, () => new Set());
	for (const query of ['mixed NAME', '[fuzz]', '(a.*)\\', 'ID.x', 'Σ']) {
		const result = await search(query);
		assert.equal(result.partial, false);
		assert.deepEqual(result.sessions.map(r => [r.sessionId, r.folder]), [['row-id.X', 'inner']]);
	}
	assert.deepEqual((await search('MUST NOT MATCH')).sessions, []);
	const full = (await search('SEARCH ROWS')).sessions;
	assert.equal(full.length, 50);
	assert.deepEqual(full.map(r => r.sessionId), Array.from({ length: 50 }, (_, i) => `match-${i}`));
	assert.equal((await search('~/FOO/work')).sessions.length, 50);
	f.write('match-0', { name: 'changed text', mtime: stamp });
	const refreshed = await f.store.catalogue(f.folders);
	assert.deepEqual((await f.store.search('changed text', refreshed, () => new Set())).sessions.map(r => r.sessionId), ['match-0']);
	assert.deepEqual((await f.store.search('[fuzz]', refreshed, () => new Set())).sessions, []);
});

test('interrupted lists closed eligible markers within seven days and dismiss leaves the transcript', async t => {
	const f = fixture(t);
	privateDirectory(markerDirectory(f.dir));
	const mark = (id, offset, extra) => {
		const file = f.write(id, { name: 'Saved', body: [message('first')], ...extra });
		const p = markerPath(f.dir, id);
		writeFileSync(p, JSON.stringify({ v: 1, sessionId: id, file, bootId: 'previous-boot', pid: 4321 }), { mode: 0o600 });
		utimesSync(p, new Date(stamp - offset), new Date(stamp - offset));
		return file;
	};
	mark('old', 7 * DAY + 1000);
	mark('outside', 0, { cwd: f.outside });
	mark('hosted', 0);
	mark('open', 0);
	mark('older', 7 * DAY);
	const file = mark('current', 1000);
	const close = await live(f, 'open');
	t.after(close);
	const scan = () => f.store.interrupted(f.folders, new Set(['hosted']));
	assert.deepEqual((await scan()).map(r => r.sessionId), ['current', 'older']);
	assert.deepEqual((await scan())[0], { sessionId: 'current', name: 'Saved', preview: 'first', cwd: '~/foo/work', at: stamp - 1000 });
	f.store.dismiss(f.store.marker('current'));
	assert.equal(existsSync(file), true);
	assert.deepEqual((await scan()).map(r => r.sessionId), ['older']);
});
