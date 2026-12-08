import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	insideFolder,
	processGone,
	readBounded,
	readJsonFile,
	subagentAuthority,
	REFRESH_BYTES,
	STATUS_MAX_BYTES,
	sessionFolderOf,
	statusFileOf,
	subagentRunsRoot,
} from "../../lib/remote-control/subagent-files.ts";

const dir = mkdtempSync(join(tmpdir(), "rc-subfiles-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("the session folder is the session file without .jsonl", () => {
	assert.equal(sessionFolderOf("/s/2026_abc.jsonl"), "/s/2026_abc");
	assert.equal(sessionFolderOf(null), undefined);
	assert.equal(sessionFolderOf("/s/x.json"), undefined);
});

test("insideFolder: strictly inside, by text; no parent steps, siblings with a common prefix, relative paths or NUL", () => {
	const f = "/s/sess";
	assert.equal(insideFolder("/s/sess/run/run-0/session.jsonl", f), true);
	assert.equal(insideFolder("/s/sess", f), false);
	assert.equal(insideFolder("/s/sess-other/x", f), false);
	assert.equal(insideFolder("/s/sess/../other/x", f), false);
	assert.equal(insideFolder("sess/x", f), false);
	assert.equal(insideFolder("/s/sess/x\0", f), false);
	assert.equal(insideFolder(42, f), false);
	assert.equal(insideFolder("/s/sess/x", undefined), false);
});

test("no component of an opened file follows symlinks; reject dot-dot, including a return into the root", async () => {
	const root = join(dir, "runs");
	const other = join(dir, "other");
	mkdirSync(join(root, "mine"), { recursive: true });
	mkdirSync(other);
	writeFileSync(join(other, "status.json"), '{"secret":1}');
	symlinkSync(other, join(root, "linked-dir"));
	symlinkSync(join(other, "status.json"), join(root, "mine", "status.json"));
	for (const f of [join(root, "linked-dir/status.json"), join(root, "mine/status.json"), root + "/../other/status.json"]) {
		assert.equal(await readJsonFile(f), undefined);
	}
	assert.equal(insideFolder(root + "/../runs/mine/status.json", root), false);
});

test("FIFO status.json is refused promptly even without a writer", async () => {
	const f = join(dir, "fifo/status.json");
	mkdirSync(join(dir, "fifo"));
	execFileSync("mkfifo", [f]);
	// Isolate even a regression to openSync: the test process cannot be hung by it.
	const url = new URL("../../lib/remote-control/subagent-files.ts", import.meta.url).href;
	execFileSync(process.execPath, ["--input-type=module", "-e", `import {readJsonFile} from '${url}'; if (await readJsonFile(process.argv[1]) !== undefined) process.exit(1);`, f], { timeout: 700, killSignal: "SIGKILL" });
});

test("async descriptor reads are bounded, including negative offsets", async () => {
	const f = join(dir, "data.txt");
	writeFileSync(f, "0123456789");
	const promise = readBounded(f, 4);
	assert.ok(promise instanceof Promise);
	assert.equal((await promise)!.buf.toString(), "0123");
	assert.equal((await readBounded(f, 100, 6))!.buf.toString(), "6789");
	assert.equal((await readBounded(f, 3, -3))!.buf.toString(), "789");
	assert.equal(await readBounded(dir, 4), undefined);
});

test("1 MiB per status file, 8 MiB for a refresh including malformed JSON", async () => {
	assert.equal(STATUS_MAX_BYTES, 1 << 20);
	assert.equal(REFRESH_BYTES, 8 << 20);
	const f = join(dir, "budget.json");
	const budget = { remaining: REFRESH_BYTES };
	writeFileSync(f, Buffer.alloc(STATUS_MAX_BYTES + 1));
	assert.equal(await readJsonFile(f, STATUS_MAX_BYTES, budget), undefined);
	assert.equal(budget.remaining, REFRESH_BYTES, "oversized file not read");
	writeFileSync(f, Buffer.alloc(STATUS_MAX_BYTES));
	for (let n = 0; n < 8; n++) assert.equal(await readJsonFile(f, STATUS_MAX_BYTES, budget), undefined);
	assert.equal(budget.remaining, 0);
	writeFileSync(f, "{}");
	assert.equal(await readJsonFile(f, STATUS_MAX_BYTES, budget), undefined);
	assert.deepEqual(await readJsonFile(f), {});
});

test("pi-subagents authority: registration and current policy must both permit; malformed and symlink fail closed", async () => {
	const agent = join(dir, "agent");
	const folder = join(agent, "extensions/subagent");
	mkdirSync(folder, { recursive: true });
	const f = join(folder, "config.json");
	const decide = subagentAuthority(agent);
	assert.deepEqual(await decide(), { stop: true, steer: true });
	writeFileSync(f, JSON.stringify({ authorityPolicy: { stopRun: "confirm", steerRun: "forbid" } }));
	const restricted = subagentAuthority(agent);
	assert.deepEqual(await restricted(), { stop: false, steer: false });
	assert.deepEqual(await decide(), { stop: false, steer: false });
	writeFileSync(f, "{}");
	assert.deepEqual(await restricted(), { stop: false, steer: false });
	for (const bad of ["{", "[]", '{"authorityPolicy":{"stopRun":null}}']) {
		writeFileSync(f, bad);
		assert.deepEqual(await decide(), { stop: false, steer: false });
	}
	rmSync(f); symlinkSync(join(dir, "budget.json"), f);
	assert.deepEqual(await decide(), { stop: false, steer: false });
});

test("the run root is pi-subagents' own (PI_SUBAGENTS_TEMP_ROOT or the per-uid temp folder); status files only for valid ids", () => {
	assert.equal(subagentRunsRoot({ PI_SUBAGENTS_TEMP_ROOT: "/tmp/sandbox" }), "/tmp/sandbox/async-subagent-runs");
	assert.equal(subagentRunsRoot({}), join(tmpdir(), `pi-subagents-uid-${process.getuid!()}`, "async-subagent-runs"));
	assert.equal(statusFileOf("/r", "6e250a84-8329"), "/r/6e250a84-8329/status.json");
	for (const bad of ["..", ".", "../x", "a/b", "", "x y"]) assert.equal(statusFileOf("/r", bad), undefined, bad);
});

test("processGone: a dead pid or another boot; no pid is never gone", () => {
	assert.equal(processGone({ pid: 5 }, "boot", () => false), true);
	assert.equal(processGone({ pid: 5 }, "boot", () => true), false);
	assert.equal(processGone({ pid: 5, bootId: "old" }, "boot", () => true), true);
	assert.equal(processGone({}, "boot", () => false), false);
	assert.equal(processGone({ pid: process.pid }, undefined), false);
});
