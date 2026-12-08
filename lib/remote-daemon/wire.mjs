import { only, requestIdOK } from './policy.mjs';

export const AUTH_LIMIT = 64 * 1024;
export const FRAME_LIMIT = 256 * 1024;

export function validHubEnvelope(message, ready) {
	if (!ready) {
		return only(message, ['t', 'hub']) && message.t === 'ready' && only(message.hub, ['name', 'version']) &&
			[message.hub.name, message.hub.version].every(v => typeof v === 'string' && v.length <= 200);
	}
	// A command with a usable reqId gets one reply. commandOf checks all its fields before dispatch.
	return (message?.t === 'pong' && only(message, ['t'])) || (message?.t === 'cmd' && requestIdOK(message.reqId));
}

// Incremental, unmasked server frames. One bounded text message plus an optional control frame;
// fragments (including empty ones) never accumulate objects. onFrame can return false to stop.
export class ServerFrames {
	constructor(onFrame, limit) {
		this.onFrame = onFrame;
		this.limit = limit;
		this.header = Buffer.alloc(10);
		this.headerUsed = 0;
		this.headerSize = 2;
		this.message = Buffer.alloc(0);
		this.used = 0;
		this.fragmented = false;
	}

	beginFrame() {
		const [first, tag] = this.header;
		const length = tag === 127 ? Number(this.header.readBigUInt64BE(2)) : tag === 126 ? this.header.readUInt16BE(2) : tag;
		this.opcode = first & 15;
		this.final = Boolean(first & 128);
		this.remaining = length;
		if ((first & 0x70) || (tag & 128) || (tag === 127 && length < 65536) || (tag === 126 && length < 126)) throw Error('invalid frame header');
		if (this.opcode >= 8) {
			if (![8, 9, 10].includes(this.opcode) || !this.final || length > 125) throw Error('invalid control frame');
			this.control = Buffer.alloc(length);
			return;
		}
		const limit = this.limit();
		if (this.opcode !== (this.fragmented ? 0 : 1) || this.used + length > limit) throw Error('invalid or oversized text frame');
		if (this.used + length > this.message.length) {
			const bigger = Buffer.allocUnsafe(Math.min(limit, Math.max(this.used + length, this.message.length * 2, 256)));
			this.message.copy(bigger, 0, 0, this.used);
			this.message = bigger;
		}
	}

	push(chunk) {
		let pos = 0;
		while (pos < chunk.length) {
			if (this.headerUsed < this.headerSize) {
				const n = Math.min(this.headerSize - this.headerUsed, chunk.length - pos);
				chunk.copy(this.header, this.headerUsed, pos, pos + n);
				this.headerUsed += n;
				pos += n;
				if (this.headerUsed < this.headerSize) break;
				const tag = this.header[1] & 127;
				this.headerSize = tag === 127 ? 10 : tag === 126 ? 4 : 2;
				if (this.headerUsed < this.headerSize) continue;
				this.beginFrame();
			}
			const n = Math.min(this.remaining, chunk.length - pos);
			if (this.control) {
				chunk.copy(this.control, this.control.length - this.remaining, pos, pos + n);
			} else {
				chunk.copy(this.message, this.used, pos, pos + n);
				this.used += n;
			}
			pos += n;
			this.remaining -= n;
			if (this.remaining) break;
			if (this.control) {
				if (this.onFrame(this.opcode, this.control) === false) return;
				this.control = undefined;
			} else {
				this.fragmented = !this.final;
				if (this.final) {
					if (this.onFrame(1, this.message.subarray(0, this.used)) === false) return;
					this.used = 0;
				}
			}
			this.headerUsed = 0;
			this.headerSize = 2;
		}
	}
}
