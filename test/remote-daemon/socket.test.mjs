import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServerFrames } from '../../lib/remote-control/websocket-frames.mjs';
import { AUTH_LIMIT, FRAME_LIMIT, validHubEnvelope } from '../../lib/remote-daemon/wire.mjs';

const frame = (opcode, data, fin = true) => Buffer.concat([Buffer.from([(fin ? 128 : 0) | opcode, data.length]), Buffer.from(data)]);
function bigHeader(n, op = 1) {
	const h = Buffer.alloc(10);
	h[0] = 128 | op;
	h[1] = 127;
	h.writeBigUInt64BE(BigInt(n), 2);
	return h;
}
test('ServerFrames parses fragmented text and interleaved controls even one byte at a time', () => {
	const got = [];
	const f = new ServerFrames((op, buf) => got.push([op, buf.toString()]), () => AUTH_LIMIT);
	const wire = Buffer.concat([frame(1, 'a', false), frame(9, 'x'), frame(0, '', false), frame(0, 'b'), frame(1, 'z'), frame(10, '')]);
	for (const byte of wire) f.push(Buffer.from([byte]));
	assert.deepEqual(got, [[9, 'x'], [1, 'ab'], [1, 'z'], [10, '']]);
});

test('ServerFrames rejects oversized declared lengths before any body, including cumulative fragments', () => {
	for (const limit of [AUTH_LIMIT, FRAME_LIMIT]) {
		const f = new ServerFrames(() => {}, () => limit);
		assert.throws(() => f.push(bigHeader(limit + 1)));
		assert.equal(f.message.length, 0);
	}
	const f = new ServerFrames(() => {}, () => 10);
	f.push(frame(1, '0123456789', false));
	assert.throws(() => f.push(Buffer.from([128, 1])));
});

test('ServerFrames rejects unsupported/binary/masked frames, fragment confusion and noncanonical lengths', () => {
	for (const wire of [[130, 0], [193, 0], [129, 128], [128, 0], [137, 126, 0, 126], [9, 0], [129, 126, 0, 3], [139, 0], [1, 0, 129, 0]]) {
		const f = new ServerFrames(() => {}, () => FRAME_LIMIT);
		assert.throws(() => f.push(Buffer.from(wire)));
	}
});

test('strict auth/ready phase ordering; only a validated envelope can reach a command reply', () => {
	const ready = { t: 'ready', hub: { name: 'Local', version: '1' } };
	assert.ok(validHubEnvelope(ready, false));
	assert.ok(!validHubEnvelope(ready, true));
	for (const frame of [null, 1, {}, [], { ...ready, viewers: 0 }, { ...ready, hub: [] }, { ...ready, hub: {} }, { ...ready, hub: { name: 'Local' } }, { ...ready, hub: { version: '1' } }, { ...ready, hub: { name: null } }, { ...ready, hub: { arbitrary: 'text' } }, { t: 'pong' }, { t: 'cmd', reqId: 'r', cmd: {} }]) {
		assert.ok(!validHubEnvelope(frame, false));
	}
	for (const frame of [{ t: 'pong', x: 1 }, { t: 'noise' }, { t: 'cmd', reqId: 2 }, { t: 'cmd', reqId: 'three\nlines' }, null, 1]) assert.ok(!validHubEnvelope(frame, true));
	assert.ok(validHubEnvelope({ t: 'pong' }, true));
	assert.ok(validHubEnvelope({ t: 'cmd', reqId: 'r' }, true));
});

test('daemon transport inherits ping/pong and stops retries on the four fatal hub close codes', async t => {
	const { HubConnection } = await import('../../lib/remote-control/connection.ts');
	const { DaemonSocket } = await import('../../lib/remote-daemon/socket.mjs');
	const { startHub, until } = await import('./fake-hub.mjs');
	const hub = await startHub(); t.after(() => hub.stop());
	for (const [code,state] of [[4401,'unauthorized'],[4403,'revoked'],[4409,'replaced'],[4426,'unsupported']]) {
		const conn = new HubConnection({ url:hub.url.replace('http:','ws:')+'/daemon', WebSocketImpl:DaemonSocket,
			auth:() => ({t:'auth',v:1,role:'daemon',deviceId:'d_local',token:'secret-local-only'}),
			onReady() {}, onState() {}, onMessage:assert.fail, pingMs:10 });
		try {
			conn.start(); const peer = await hub.peer('/daemon');
			await until(() => peer.frames.some(f => f.t === 'ping'),'daemon ping');
			const close = Buffer.from([0x88,2,0,0]); close.writeUInt16BE(code,2);
			if (code === 4401) {
				conn.ws.incoming(8, close.subarray(2)); // refuse on the close frame itself, before TCP FIN
				assert.equal(conn.state, state);
			} else peer.s.write(close);
			await until(() => conn.stopped && conn.state === state,'fatal state');
			assert.equal(conn.retryTimer,undefined);
			await until(() => peer.closed, 'previous test connection closed');
		} finally { await conn.stop(); }
	}
});
