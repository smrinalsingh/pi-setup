// WebSocket interface used by HubConnection. The global WebSocket delivers a message only AFTER
// buffering it all; the daemon must reject a hostile declared length before waiting for its body.
import { request } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { AUTH_LIMIT, FRAME_LIMIT, ServerFrames, validHubEnvelope } from './wire.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const utf8 = new TextDecoder('utf-8', { fatal: true });

export class DaemonSocket extends EventTarget {
	constructor(address) {
		super();
		const url = new URL(address);
		if (url.protocol !== 'ws:') throw Error('daemon requires a ws:// LAN pairing');
		url.protocol = 'http:';
		const key = randomBytes(16).toString('base64');
		this.readyState = 0;
		this.ready = false;
		this.code = 1006;
		this.frames = new ServerFrames((op, data) => this.incoming(op, data), () => this.ready ? FRAME_LIMIT : AUTH_LIMIT);
		this.req = request(url, {
			agent: false,
			maxHeaderSize: 16384,
			headers: {
				Connection: 'Upgrade',
				Upgrade: 'websocket',
				'Sec-WebSocket-Version': '13',
				'Sec-WebSocket-Key': key
			}
		});
		this.req.on('error', () => this.closed());
		this.req.on('response', res => {
			res.destroy();
			this.closed();
		});
		this.req.once('upgrade', (res, socket, head) => {
			const expected = createHash('sha1').update(key + GUID).digest('base64');
			const headers = res.headers;
			if (this.readyState !== 0 || res.statusCode !== 101 || headers.upgrade?.toLowerCase() !== 'websocket' ||
				!headers.connection?.toLowerCase().split(/\s*,\s*/).includes('upgrade') || headers['sec-websocket-accept'] !== expected ||
				Object.hasOwn(headers, 'sec-websocket-extensions') || Object.hasOwn(headers, 'sec-websocket-protocol')) {
				socket.destroy();
				return this.closed();
			}
			this.socket = socket;
			this.readyState = 1;
			const consume = data => {
				if (this.readyState === 1) {
					try {
						this.frames.push(data);
					} catch {
						this.close(4400);
					}
				}
			};
			socket.on('error', () => socket.destroy());
			socket.on('close', () => { clearTimeout(this.closeTimer); this.closed(); });
			socket.on('end', () => socket.destroy());
			socket.on('data', consume);
			this.onopen?.();
			consume(head);
		});
		this.req.end();
	}

	incoming(op, data) {
		if (op === 8) {
			if (data.length === 1) throw Error();
			const code = data.length ? data.readUInt16BE(0) : 1000;
			if (!(code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code) || code >= 3000 && code <= 4999)) throw Error();
			utf8.decode(data.subarray(2));
			this.close(code);
			// Act on a credential refusal now, not when the peer eventually closes TCP.
			this.closed();
			return false;
		}
		if (op === 9) this.write(10, data);
		if (op !== 1) return this.readyState === 1;
		const text = utf8.decode(data);
		const msg = JSON.parse(text);
		if (!validHubEnvelope(msg, this.ready)) throw Error('invalid hub envelope');
		this.ready = true;
		// HubConnection parses the validated text; commandOf does exact-field checking before dispatch.
		this.onmessage?.({ data: text });
		return this.readyState === 1;
	}

	write(op, data) {
		if (this.socket.writableLength > FRAME_LIMIT) {
			this.socket.destroy();
			return;
		}
		const len = data.length,
			off = len < 126 ? 2 : len < 65536 ? 4 : 10;
		const b = Buffer.allocUnsafe(off + 4 + len);
		b[0] = 128 | op;
		b[1] = 128 | (off === 2 ? len : off === 4 ? 126 : 127);
		if (off === 4) b.writeUInt16BE(len, 2);
		if (off === 10) b.writeBigUInt64BE(BigInt(len), 2);
		randomBytes(4).copy(b, off);
		for (let i = 0; i < len; i++) b[off + 4 + i] = data[i] ^ b[off + i % 4];
		this.socket.write(b);
	}

	send(text) {
		const data = Buffer.from(text);
		if (this.readyState !== 1 || data.length > (this.ready ? FRAME_LIMIT : AUTH_LIMIT)) throw Error('frame too large or socket not open');
		this.write(1, data);
	}

	close(code = 1000) {
		if (this.readyState >= 2) return;
		this.code = code;
		this.readyState = 2;
		if (!this.socket) {
			this.req.destroy();
			return this.closed();
		}
		const b = Buffer.alloc(2);
		b.writeUInt16BE(code);
		this.write(8, b);
		this.socket.end();
		this.closeTimer = setTimeout(() => this.socket.destroy(), 400);
		this.closeTimer.unref();
	}

	closed() {
		if (this.readyState === 3) return;
		this.readyState = 3;
		this.onclose?.({ code: this.code, reason: '' });
		this.dispatchEvent(new Event('close'));
	}
}
