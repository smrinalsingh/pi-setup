// Loopback-only peer for both routes. Records by connection, so tests cannot mistake an agent for a daemon.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Server as HttpsServer } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';

export async function until(check, label, ms = 12000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		const v = check();
		if (v) return v;
		await sleep(20);
	}
	throw Error(`timed out: ${label}`);
}

export async function startHub(port = 0, token = 'secret-local-only', serverFor = createServer) {
	const peers = [],
		sockets = new Set();
	let turns = 0;
	const server = serverFor(async (req, res) => {
		if (req.method === 'POST' && req.url === '/pair') {
			let body = '';
			for await (const chunk of req) body += chunk;
			if (JSON.parse(body).code === 'TEST-K7QF') {
				res.setHeader('Content-Type', 'application/json');
				return res.end(JSON.stringify({ deviceId: 'd_local', token: 'secret-local-only', hubName: 'Local' }));
			}
		}
		// Deterministic local model transport. Real pi still makes a complete streaming SDK turn.
		if (req.method === 'POST' && req.url === '/v1/chat/completions') {
			for await (const _ of req) {}
			turns++;
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			for (const [delta, reason] of [[{ role: 'assistant', content: 'hosted-answer' }, null], [{}, 'stop']]) {
				res.write(`data: ${JSON.stringify({
					id: 'chat-1',
					object: 'chat.completion.chunk',
					created: 1,
					model: 'local',
					choices: [{ index: 0, delta, finish_reason: reason }]
				})}\n\n`);
			}
			return res.end('data: [DONE]\n\n');
		}
		res.writeHead(404);
		res.end();
	});
	server.on('connection', s => {
		sockets.add(s);
		s.on('close', () => sockets.delete(s));
		s.on('error', () => {});
	});
	server.on('upgrade', (req, s) => {
		if (!['/agent', '/daemon'].includes(req.url) || req.headers.origin) return s.destroy();
		const hash = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
		s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${hash}\r\n\r\n`);
		const peer = {
			path: req.url,
			frames: [],
			s,
			closed: false,
			send(msg) {
				const payload = Buffer.from(JSON.stringify(msg));
				const l = payload.length;
				const header = Buffer.from(l < 126 ? [129, l] : l < 65536 ? [129, 126, l >> 8, l & 255] : [129, 127, 0, 0, 0, 0, 0, 0, 0, 0]);
				if (l >= 65536) header.writeBigUInt64BE(BigInt(l), 2);
				s.write(Buffer.concat([header, payload]));
			},
			async cmd(cmd) {
				const reqId = randomUUID();
				peer.send({ t: 'cmd', reqId, cmd });
				return until(() => peer.frames.find(f => f.t === 'reply' && f.reqId === reqId), `reply ${cmd.t}`, 35000);
			}
		};
		peers.push(peer);
		let buf = Buffer.alloc(0);
		s.on('close', () => {
			peer.closed = true;
		});
		s.on('data', chunk => {
			buf = Buffer.concat([buf, chunk]);
			while (buf.length >= 2) {
				const op = buf[0] & 15;
				let l = buf[1] & 127,
					off = l === 127 ? 10 : l === 126 ? 4 : 2;
				if (buf.length < off + 4) return;
				if (off === 10) l = Number(buf.readBigUInt64BE(2));
				else if (off === 4) l = buf.readUInt16BE(2);
				if (buf.length < off + 4 + l) return;
				const b = buf.subarray(off + 4, off + 4 + l);
				for (let i = 0; i < l; i++) b[i] ^= buf[off + i % 4];
				buf = buf.subarray(off + 4 + l);
				if (op === 8) {
					peer.closed = true;
					peer.closeCode = b.length >= 2 ? b.readUInt16BE(0) : 0;
					return s.end(Buffer.from([136, 0]));
				}
				if (op !== 1) continue;
				const msg = JSON.parse(b);
				peer.frames.push(msg);
				if (!peer.auth) {
					if (msg.t !== 'auth' || msg.deviceId !== 'd_local' || msg.token !== token) return s.destroy();
					peer.auth = msg;
					peer.send({
						t: 'ready',
						hub: { name: 'Local', version: 'test' },
						...(req.url === '/agent' ? { viewers: 1, features: [] } : {})
					});
				} else if (msg.t === 'ping') peer.send({ t: 'pong' });
			}
		});
	});
	await new Promise(ok => server.listen(port, '127.0.0.1', ok));
	port = server.address().port;
	return {
		url: `${server instanceof HttpsServer ? 'https' : 'http'}://127.0.0.1:${port}`,
		port,
		peers,
		turns: () => turns,
		peer: (path, id) => until(() => peers.findLast(p => p.path === path && p.auth && !p.closed && (!id || p.auth.session?.id === id)), path),
		stop: () => new Promise(ok => {
			for (const s of sockets) s.destroy();
			server.close(ok);
		})
	};
}
