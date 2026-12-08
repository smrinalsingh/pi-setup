import { StringDecoder } from "node:string_decoder";

const CUT = "…[truncated]";
const MAX_LINE = 2000;
export function clipText(text: string, length: number) {
	const cut = text.slice(0, length);
	return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** The bytes of an incomplete UTF-8 sequence at the end of `bytes` (at most 3). */
function incompleteUtf8(bytes: Buffer) {
	for (let back = 1; back <= Math.min(3, bytes.length); back++) {
		const b = bytes[bytes.length - back];
		if ((b & 0xc0) === 0x80) continue;
		const need = b >= 0xf5 ? 0 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc2 ? 2 : 0;
		return need > back ? bytes.subarray(bytes.length - back) : Buffer.alloc(0);
	}
	return Buffer.alloc(0);
}

/** UTF-8 and terminal escape sequences can span chunks, but never span two pipes. */
export class PipeDecoder {
	private decoder = new StringDecoder("utf8");
	private escape: "text" | "esc" | "csi" | "string" | "stringEsc" | "intermediate" = "text";
	private held = Buffer.alloc(0);
	write(bytes: Buffer) {
		this.held = Buffer.from(incompleteUtf8(bytes.length >= 3 ? bytes.subarray(-3) : Buffer.concat([this.held, bytes])));
		return this.sanitize(this.decoder.write(bytes));
	}
	end() {
		this.held = Buffer.alloc(0);
		return this.sanitize(this.decoder.end());
	}
	/** The start of a UTF-8 sequence the next chunk completes: received, not yet part of any text. */
	pending(): Buffer {
		return this.held;
	}
	private sanitize(text: string) {
		let visible = "";
		for (const c of text) {
			if (this.escape === "string" || this.escape === "stringEsc") {
				if (c === "\x07" || c === "\x9c" || (this.escape === "stringEsc" && c === "\\")) this.escape = "text";
				else this.escape = c === "\x1b" ? "stringEsc" : "string";
				continue;
			}
			if (c === "\x1b") {
				this.escape = "esc";
				continue;
			}
			if (c === "\x9b" || (this.escape === "esc" && c === "[")) {
				this.escape = "csi";
				continue;
			}
			if ("\x90\x98\x9d\x9e\x9f".includes(c) || (this.escape === "esc" && "]PX^_".includes(c))) {
				this.escape = "string";
				continue;
			}
			if (this.escape === "csi") {
				if (c >= "@" && c <= "~") this.escape = "text";
				continue;
			}
			if (this.escape !== "text") {
				this.escape = c >= " " && c <= "/" ? "intermediate" : "text";
				continue;
			}
			if ((c >= "\u202a" && c <= "\u202e") || (c >= "\u2066" && c <= "\u2069")) continue;
			if (c === "\n" || c === "\t" || (c >= " " && !(c >= "\x7f" && c <= "\x9f") && !(c >= "\ufff9" && c <= "\ufffb")))
				visible += c;
		}
		return visible;
	}
}

/** Assemble lines from already sanitized fragments in arrival order. */
export class LineBuffer {
	private line = "";
	private cut = false;
	// Do not publish a suffix that could later be replaced by the truncation marker.
	get partial(): string {
		return this.cut ? clipText(this.line, MAX_LINE - CUT.length) + CUT : clipText(this.line, MAX_LINE - CUT.length);
	}
	/** The live line as it will be committed; `partial` is a prefix of it. */
	get held(): string {
		return this.cut ? this.partial : this.line;
	}
	private take(): string {
		const text = this.cut ? clipText(this.line, MAX_LINE - CUT.length) + CUT : this.line;
		this.line = "";
		this.cut = false;
		return text;
	}
	end(): string[] {
		return this.line || this.cut ? [this.take()] : [];
	}
	write(text: string): string[] {
		const lines: string[] = [];
		for (const c of text) {
			if (c === "\n") lines.push(this.take());
			else if (this.line.length + c.length <= MAX_LINE && !this.cut) this.line += c;
			else this.cut = true;
		}
		return lines;
	}
}

export function oneLine(text: string, limit: number): string {
	const decoder = new PipeDecoder(),
		lines = new LineBuffer();
	const rows = lines.write(decoder.write(Buffer.from(text)) + decoder.end());
	return clipText([...rows, ...lines.end()].join(" ").replaceAll("\t", " "), limit);
}

export interface ReadOptions {
	/** Preserve line ends; with a cursor, read through the current end rather than paging by lines. */
	mode?: "wire";
	lines?: number;
	cursor?: number;
}

/** Byte ring of complete, sanitised lines plus the live fragment. Even 256 KiB of just newlines
 * costs 256 KiB, not hundreds of thousands of line objects. Cursor = opaque sanitised byte offset. */
export class OutputTail {
	private ring: Buffer;
	private oldest = 0;
	private end = 0;
	private fragment = Buffer.alloc(0);
	private syntheticNewline = false;
	droppedBytes = 0;
	constructor(capacity = 256 * 1024) {
		this.ring = Buffer.allocUnsafe(capacity + 1);
	}

	append(line: string) {
		this.appendLines([line]);
	}
	appendLines(lines: string[], terminated = true) {
		if (!lines.length) return;
		// Display reads have always counted an unterminated final row as a complete line.
		this.syntheticNewline = !terminated;
		const chunk = Buffer.from(lines.join("\n") + "\n");
		this.end += chunk.length;
		const keep = chunk.subarray(Math.max(0, chunk.length - this.ring.length));
		const pos = (this.end - keep.length) % this.ring.length;
		const copied = keep.copy(this.ring, pos);
		if (copied < keep.length) keep.copy(this.ring, 0, copied);
		this.partial("");
	}
	partial(text: string) {
		this.fragment = Buffer.from(text);
		const first = Math.min(this.end, this.end + this.fragment.length - (this.ring.length - 1));
		if (first <= this.oldest) return;
		// One extra byte in the ring tells whether the first retained byte is on a line boundary.
		this.oldest = first;
		while (this.oldest < this.end && this.byte(this.oldest - 1) !== 10) this.oldest++;
	}
	private byte(offset: number) {
		return offset < this.end ? this.ring[offset % this.ring.length] : this.fragment[offset - this.end];
	}
	private text(start: number, stop: number) {
		if (stop <= start) return "";
		const pieces = [];
		if (start < this.end) {
			const pos = start % this.ring.length,
				size = Math.min(stop, this.end) - start;
			const n = Math.min(size, this.ring.length - pos);
			pieces.push(this.ring.subarray(pos, pos + n));
			if (size > n) pieces.push(this.ring.subarray(0, size - n));
		}
		if (stop > this.end) pieces.push(this.fragment.subarray(Math.max(0, start - this.end), stop - this.end));
		return Buffer.concat(pieces).toString("utf8");
	}
	read({ lines = 50, cursor, mode }: ReadOptions = {}) {
		if (!Number.isInteger(lines) || lines < 1 || lines > 400) throw new Error("lines must be 1 to 400");
		const wire = mode === "wire";
		const end = this.end + this.fragment.length - (wire && this.syntheticNewline ? 1 : 0);
		if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > end))
			throw new Error("Invalid shell read cursor");
		let start = this.oldest,
			stop = end;
		if (cursor === undefined) {
			// A final terminator belongs to the preceding line, not an extra empty row.
			for (let i = end - 2; i >= this.oldest; i--)
				if (this.byte(i) === 10 && --lines === 0) {
					start = i + 1;
					break;
				}
		} else {
			start = Math.max(start, cursor);
			if (!wire) for (let i = start; i < end; i++)
				if (this.byte(i) === 10 && --lines === 0) {
					stop = i + 1;
					break;
				}
		}
		const text = this.text(start, !wire && stop > start && this.byte(stop - 1) === 10 ? stop - 1 : stop);
		return { text, cursor: stop, dropped: this.droppedBytes > 0 || (cursor ?? 0) < this.oldest };
	}
}
