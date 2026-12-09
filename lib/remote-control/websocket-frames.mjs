import { randomBytes } from 'node:crypto';

export function maskedClientFrame(opcode, data) {
	const len = data.length;
	const off = len < 126 ? 2 : len < 65536 ? 4 : 10;
	const frame = Buffer.allocUnsafe(off + 4 + len);
	frame[0] = 128 | opcode;
	frame[1] = 128 | (off === 2 ? len : off === 4 ? 126 : 127);
	if (off === 4) frame.writeUInt16BE(len, 2);
	if (off === 10) frame.writeBigUInt64BE(BigInt(len), 2);
	randomBytes(4).copy(frame, off);
	for (let i = 0; i < len; i++) frame[off + 4 + i] = data[i] ^ frame[off + i % 4];
	return frame;
}

// Incremental, unmasked server frames. One bounded message plus an optional control frame;
// fragments (including empty ones) never accumulate objects. onMessage can return false to stop.
export class ServerFrames {
	/** @param {() => void} [onFrameEnd] Runs for every complete frame, including non-final fragments. */
	constructor(onMessage, limit, dataOpcode = 1, onFrameEnd) {
		this.onMessage = onMessage;
		this.limit = limit;
		this.dataOpcode = dataOpcode;
		this.onFrameEnd = onFrameEnd;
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
		if (this.opcode !== (this.fragmented ? 0 : this.dataOpcode) || this.used + length > limit) throw Error('invalid or oversized data frame');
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
			this.onFrameEnd?.();
			if (this.control) {
				if (this.onMessage(this.opcode, this.control) === false) return;
				this.control = undefined;
			} else {
				this.fragmented = !this.final;
				if (this.final) {
					if (this.onMessage(this.dataOpcode, this.message.subarray(0, this.used)) === false) return;
					this.used = 0;
				}
			}
			this.headerUsed = 0;
			this.headerSize = 2;
		}
	}
}
