import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRcArgs, rcCompletions } from "../../lib/remote-control/args.ts";

test("parseRcArgs: plain subcommands", () => {
	assert.deepEqual(parseRcArgs(""), { cmd: "default" });
	assert.deepEqual(parseRcArgs("   "), { cmd: "default" });
	for (const c of ["on", "off", "status", "unpair", "settings"]) assert.deepEqual(parseRcArgs(c), { cmd: c });
	assert.deepEqual(parseRcArgs(" ON "), { cmd: "on" });
	assert.equal(parseRcArgs("status now").cmd, "error");
	assert.match((parseRcArgs("frob") as { message: string }).message, /Unknown subcommand "frob"/);
});

test("parseRcArgs: pair with and without url, codes with spaces", () => {
	assert.deepEqual(parseRcArgs("pair K7QF-3MXD"), { cmd: "pair", code: "K7QF-3MXD" });
	assert.deepEqual(parseRcArgs("pair K7QF 3MXD"), { cmd: "pair", code: "K7QF3MXD" });
	assert.deepEqual(parseRcArgs("pair http://192.0.2.10:8377 K7QF-3MXD"), { cmd: "pair", url: "http://192.0.2.10:8377", code: "K7QF-3MXD" });
	assert.deepEqual(parseRcArgs("pair hub.example:8377 k7qf 3mxd"), { cmd: "pair", url: "hub.example:8377", code: "k7qf3mxd" });
	assert.equal(parseRcArgs("pair").cmd, "error");
	assert.equal(parseRcArgs("pair http://h:1").cmd, "error");
});

test("parseRcArgs: auto", () => {
	assert.deepEqual(parseRcArgs("auto"), { cmd: "auto" });
	assert.deepEqual(parseRcArgs("auto on"), { cmd: "auto", value: true });
	assert.deepEqual(parseRcArgs("auto OFF"), { cmd: "auto", value: false });
	assert.equal(parseRcArgs("auto maybe").cmd, "error");
	assert.equal(parseRcArgs("auto on off").cmd, "error");
});

test("parseRcArgs: take accepts one literal id prefix or opens the picker", () => {
	assert.deepEqual(parseRcArgs("take"), { cmd: "take" });
	assert.deepEqual(parseRcArgs("take 0199-"), { cmd: "take", prefix: "0199-" });
	assert.equal(parseRcArgs("take ../session").cmd, "error");
	assert.equal(parseRcArgs("take a b").cmd, "error");
});

test("rcCompletions offers subcommands and auto values", () => {
	assert.deepEqual(
		rcCompletions("")!.map((c) => c.value),
		["on", "off", "status", "pair", "unpair", "auto", "settings", "take"],
	);
	assert.deepEqual(rcCompletions("o")!.map((c) => c.value), ["on", "off"]);
	assert.deepEqual(rcCompletions("s")!.map((c) => c.value), ["status", "settings"]);
	assert.ok(rcCompletions("p")![0].description);
	assert.equal(rcCompletions("x"), null);
	assert.deepEqual(rcCompletions("auto ")!.map((c) => c.value), ["auto on", "auto off"]);
	assert.deepEqual(rcCompletions("auto of")!.map((c) => c.value), ["auto off"]);
	assert.equal(rcCompletions("pair K7"), null);
});
