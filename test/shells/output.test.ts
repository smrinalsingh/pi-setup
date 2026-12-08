import test from "node:test";
import assert from "node:assert/strict";
import { LineBuffer, oneLine, OutputTail, PipeDecoder } from "../../lib/shells/output.ts";

test("PipeDecoder: split UTF-8, malformed UTF-8, CSI, OSC, DCS, C0/C1 and an unfinished line", () => {
	const bytes = Buffer.concat([
		Buffer.from("a😄\x1b[31mx\x1b[0m\x1b]8;;hidden\x1b\\link\x1b]8;;\x07\x1bPignored\x1b\\\u009b2J\r\x08\x00\t\n"),
		Buffer.from([0xff]),
	]);
	const d = new PipeDecoder();
	assert.equal(Array.from(bytes, (b) => d.write(Buffer.from([b]))).join("") + d.end(), "a😄xlink\t\n�");
	assert.equal(oneLine("\x1b[2Jhi\nx\tfoo", 20), "hi x foo");
});
test("LineBuffer: a 1 MiB line is bounded while arriving, tagged once, and does not eat the next line", () => {
	const d = new LineBuffer();
	for (let i = 0; i < 32; i++) assert.deepEqual(d.write("a".repeat(32768)), []);
	const [line, next] = d.write("\nnext\n");
	assert.equal(line.length, 2000);
	assert.match(line, /…\[truncated\]$/);
	assert.equal(next, "next");
	assert.deepEqual(d.end(), []);
});
test("OutputTail: byte budget, stale cursor pages from oldest retained; no-cursor reads tail", () => {
	const tail = new OutputTail(10);
	for (const s of ["ab", "cd", "界", "x"]) tail.append(s);
	assert.deepEqual(tail.read({ lines: 1 }), { text: "x", cursor: 12, dropped: true });
	assert.deepEqual(tail.read({ cursor: 0, lines: 2 }), { text: "cd\n界", cursor: 10, dropped: true });
	assert.deepEqual(tail.read({ cursor: 10 }), { text: "x", cursor: 12, dropped: false });
	assert.deepEqual(tail.read({ cursor: 12 }), { text: "", cursor: 12, dropped: false });
	tail.droppedBytes = 1;
	assert.ok(tail.read({ cursor: 12 }).dropped);
	for (const opts of [{ lines: 401 }, { lines: 0 }, { cursor: -1 }, { cursor: 13 }]) assert.throws(() => tail.read(opts));
});
test("OutputTail: empty lines cost space; ring wrap preserves cursor numbers", () => {
	const t = new OutputTail(10);
	for (let i = 0; i < 20000; i++) t.append("");
	assert.deepEqual(t.read({ cursor: 0, lines: 1 }), { text: "", cursor: 19991, dropped: true });
});
test("OutputTail: cursor resumes within a live multibyte fragment, across its newline and ring wrap", () => {
	const d = new LineBuffer(),
		t = new OutputTail(24);
	const write = (text: string) => {
		t.appendLines(d.write(text));
		t.partial(d.partial);
	};
	write("hi 界");
	const a = t.read();
	assert.equal(a.text, "hi 界");
	assert.equal(a.cursor, 6);
	write("!\nnext");
	const b = t.read({ cursor: a.cursor });
	assert.equal(b.text, "!\nnext");
	assert.equal(t.read({ lines: 1 }).text, "next");
	write("\nthree\nfour\nfive\nsix\n");
	const r = t.read({ cursor: b.cursor });
	assert.ok(r.dropped);
	assert.equal(r.text, "three\nfour\nfive\nsix");
	assert.equal(t.read({ lines: 1 }).text, "six");
});
