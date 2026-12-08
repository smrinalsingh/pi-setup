import test from "node:test";
import assert from "node:assert/strict";
import { WakeBatcher, messageText, OUTPUT_LABEL } from "../../lib/shells/wakes.ts";
import { startInfo, finish } from "../../lib/shells/jobs.ts";
import { FakeClock } from "./fake-clock.ts";
const monitor = (n = 1) => startInfo(`s${n}`, { command: `monitor${n}`, wake: "lines" }, 0);
function setup() {
	const c = new FakeClock(),
		w = new WakeBatcher(c),
		sent: string[] = [];
	w.bind((n) => sent.push(messageText(n)));
	return { c, w, sent };
}
test("WakeBatcher: 1s gathering, 10s spacing, silence does not schedule", () => {
	const { c, w, sent } = setup(),
		j = monitor();
	w.lines(j, []);
	assert.equal(c.timers.size, 0);
	w.lines(j, ["first"]);
	c.tick(999);
	w.lines(j, ["second"]);
	assert.deepEqual(sent, []);
	c.tick(1);
	assert.match(sent[0], /first\nsecond/);
	w.lines(j, ["waiting"]);
	c.tick(9999);
	assert.equal(sent.length, 1);
	c.tick(1);
	assert.match(sent[1], /waiting/);
});
test("WakeBatcher: several due jobs share a labelled <=4000 char message, lines <=500, omissions counted", () => {
	const { c, w, sent } = setup();
	for (const j of [monitor(1), monitor(2)]) w.lines(j, Array(80).fill("x".repeat(501)));
	c.tick(1000);
	assert.equal(sent.length, 1);
	const [msg] = sent;
	assert.ok(msg.startsWith(OUTPUT_LABEL));
	assert.ok(msg.length <= 4000);
	assert.match(msg, /monitor1/);
	assert.match(msg, /monitor2/);
	const rows = msg.split("\n").filter((l) => l.startsWith("x"));
	assert.ok(rows.length > 0 && rows.every((l) => l.length === 500));
	assert.equal([...msg.matchAll(/\[(\d+) lines left out[^\]]*\]/g)].reduce((n, m) => n + Number(m[1]), 0) + rows.length, 160);
});
test("WakeBatcher: 30th message announces cap exactly once; later exit always reported", () => {
	const { c, w, sent } = setup(),
		j = monitor();
	for (let i = 0; i < 110; i++) {
		w.lines(j, ["yes"]);
		c.tick(10000);
	}
	assert.equal(sent.length, 30);
	assert.equal(sent.filter((s) => s.includes("no more line wakes")).length, 1);
	assert.match(sent[29], /30 messages/);
	finish(j, "exited", 3, c.now());
	w.ended(j, "tail");
	c.tick(0);
	assert.match(sent.at(-1)!, /exited \(3\).*\ntail/);
});
test("WakeBatcher: exit replaces pending lines; stop/shutdown/none are silent; timeout is not", () => {
	const { c, w, sent } = setup(),
		j = monitor();
	w.lines(j, ["line"]);
	finish(j, "killed", "SIGTERM", 2000);
	w.ended(j, "tail", "timeout");
	c.tick(0);
	assert.equal(sent.length, 1);
	assert.doesNotMatch(sent[0], /printed:/);
	assert.match(sent[0], /killed \(SIGTERM\) · timeout after 2s\ntail/);
	for (const why of ["stop", "shutdown"]) {
		const another = monitor(2);
		w.lines(another, ["silent"]);
		w.ended(another, "", why);
	}
	w.ended({ ...j, wake: "none" }, "never");
	c.tick(10000);
	assert.equal(sent.length, 1);
});

for (const count of [1, 8]) test(`WakeBatcher: 20 x 2000 exit rows replace pending monitor output for ${count} job(s)`, () => {
	const { c, w, sent } = setup();
	for (let i = 1; i <= count; i++) {
		const j = monitor(i);
		w.lines(j, ["pending-match"]);
		finish(j, "exited", 0, 0);
		w.ended(j, Array.from({ length: 20 }, (_, k) => `x${k}:`.padEnd(2000, "x")).join("\n"));
	}
	c.tick(0);
	assert.equal(sent.length, 1);
	const [msg] = sent;
	assert.ok(msg.length <= 4000, `${msg.length} chars`);
	assert.doesNotMatch(msg, /pending-match|printed:/);
	assert.match(msg, /read/);
	for (let i = 1; i <= count; i++) assert.match(msg, new RegExp(`monitor${i} `));
	const rows = msg.split("\n").filter((s) => s.startsWith("x"));
	assert.ok(rows.length && rows.every((l) => l.length === 200));
	assert.equal(rows.filter((s) => s.startsWith("x19:")).length, count, "prefer the latest diagnostics for each exit");
	assert.equal([...msg.matchAll(/(\d+) lines left out/g)].reduce((n, m) => n + Number(m[1]), rows.length), count * 20);
});

test("WakeBatcher: even more completions than fit headings in one held message are accounted for", () => {
	const { c, w, sent } = setup();
	for (let i = 1; i <= 250; i++) {
		const j = monitor(i);
		finish(j, "exited", 1, 0);
		w.ended(j, "row");
	}
	c.tick(0);
	const [msg] = sent;
	assert.ok(msg.length <= 4000);
	const folded = Number(msg.match(/(\d+) other job completions/)?.[1] ?? 0);
	assert.equal(folded + [...msg.matchAll(/\(s\d+\)/g)].length, 250);
	assert.match(msg, /lines left out/);
});

test("WakeBatcher: clipping simultaneous long reports never hides a retained lost job", () => {
	const { c, w, sent } = setup();
	for (let i = 1; i <= 8; i++) {
		const j = monitor(i);
		finish(j, "lost", "Shell helper exited before cleanup could be confirmed", 0);
		w.ended(j, "", `${j.id} may still be running. Verify its command and working directory (${"x".repeat(500)}). Stop verified processes by hand.`);
	}
	c.tick(0);
	assert.ok(sent[0].length <= 4000);
	for (let i = 1; i <= 8; i++) assert.match(sent[0], new RegExp(`s${i}\\b.*may still be running`));
});

test("WakeBatcher: folded completions want a turn only if one of them did (all quiet, mixed)", () => {
	for (const loud of [undefined, 1]) {
		const c = new FakeClock(),
			w = new WakeBatcher(c),
			sent: { title: string; noTurn?: boolean }[][] = [];
		w.bind((n) => sent.push(n));
		for (let i = 1; i <= 150; i++) {
			const j = startInfo(`s${i}`, { command: "x", name: `quiet-command-${String(i).padStart(26, "0")}`, wake: "exit" }, 0);
			finish(j, "exited", 0, 0);
			w.ended(j, "row", undefined, i !== loud);
		}
		c.tick(0);
		const [notices] = sent;
		const folded = notices.find((n) => /other job completions/.test(n.title))!;
		assert.ok(folded, "some completions were folded");
		if (loud === undefined) assert.ok(notices.every((n) => n.noTurn), "all quiet: nothing wants a turn");
		else {
			assert.equal(folded.noTurn, undefined, "a folded completion wanted a turn");
			assert.ok(notices.filter((n) => n !== folded).every((n) => n.noTurn));
		}
	}
});
test("WakeBatcher: a held exit report the model has already read is dropped; others and lost warnings stay", () => {
	const c = new FakeClock(),
		w = new WakeBatcher(c),
		sent: string[] = [];
	// Unbound, as while the agent is busy: reports wait.
	const [read, other, lost] = [monitor(1), monitor(2), monitor(3)];
	finish(read, "exited", 0, 0);
	finish(other, "exited", 1, 0);
	finish(lost, "lost", "lost", 0);
	for (const j of [read, other, lost]) w.ended(j, "tail");
	w.seen("s1");
	w.seen("s3");
	w.seen("s9");
	w.bind((n) => sent.push(messageText(n)));
	c.tick(0);
	assert.equal(sent.length, 1);
	assert.doesNotMatch(sent[0], /monitor1/);
	assert.match(sent[0], /monitor2 \(s2\) exited \(1\)/);
	assert.match(sent[0], /s3 lost|monitor3/);
	// All read: nothing is sent and no turn starts.
	const quiet = monitor(4);
	finish(quiet, "exited", 0, 0);
	w.bind();
	w.ended(quiet, "tail");
	w.seen("s4");
	w.bind((n) => sent.push(messageText(n)));
	c.tick(10000);
	assert.equal(sent.length, 1);
});
