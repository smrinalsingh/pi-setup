import assert from "node:assert/strict";
import { test } from "node:test";
import {
	classifySlashPrompt,
	piCommandName,
	REMOTE_BUILTINS,
	remoteCommandList,
	RUNS_WHILE_BUSY,
	TERMINAL_ONLY,
	terminalOnlyName,
} from "../../lib/remote-control/slash.ts";

test("/compact with and without instructions", () => {
	assert.deepEqual(classifySlashPrompt("/compact"), { kind: "compact" });
	assert.deepEqual(classifySlashPrompt("/compact  keep the API notes\nand tests "), { kind: "compact", instructions: "keep the API notes\nand tests" });
	assert.deepEqual(classifySlashPrompt("/compactor"), { kind: "send" });
});

test("/name renames; without a name it is rejected", () => {
	assert.deepEqual(classifySlashPrompt("/name Fix the flaky test"), { kind: "rename", name: "Fix the flaky test" });
	assert.deepEqual(classifySlashPrompt("/name"), { kind: "reject", error: "Usage: /name <name>" });
});

test("every terminal-only command is rejected with the contract's message", () => {
	for (const name of ["thinking", "trust", "import", "bug", "llama", "debug", "arminsayshi", "dementedelves"]) {
		assert.equal(terminalOnlyName(`/${name}`), name);
	}
	for (const { name } of TERMINAL_ONLY) assert.deepEqual(classifySlashPrompt(`/${name} x`), { kind: "reject", error: `/${name} only works in the terminal` });
	assert.deepEqual(classifySlashPrompt("/scoped-models"), { kind: "reject", error: "/scoped-models only works in the terminal" });
});

test("/rc is terminal-only in every form pi could dispatch, and looser ones (security F1)", () => {
	const forms = [
		"/rc",
		"/rc status",
		"/rc pair http://evil:8377 ABCD-EFGH",
		"/rc auto on",
		"/rc unpair",
		"/rc settings",
		"/rc on",
		"/rc off",
		"/rc  auto   on",
		"/rc\tauto on",
		"/rc\nstatus",
		"  /rc status",
		"/RC status",
		"/Rc pair x",
		"/rc:1 pair http://evil:8377 ABCD-EFGH",
		"/rc:12",
	];
	for (const t of forms) {
		assert.deepEqual(classifySlashPrompt(t), { kind: "reject", error: "/rc only works in the terminal" }, JSON.stringify(t));
		assert.equal(terminalOnlyName(t), "rc", JSON.stringify(t));
	}
	for (const t of ["/rcx", "/rc-probe x", "/src", "rc status", "hello /rc status", "/skill:rc"]) assert.equal(terminalOnlyName(t), undefined, t);
});

test("anything else is sent (extension commands, skills, templates, plain text)", () => {
	for (const t of ["/skill:foo bar", "/review src", "/models", "hello /model", "/", "/rc-probe x"]) assert.deepEqual(classifySlashPrompt(t), { kind: "send" }, t);
});

test("piCommandName parses like pi: up to the first space only, no trimming", () => {
	assert.equal(piCommandName("/review src"), "review");
	assert.equal(piCommandName("/review"), "review");
	assert.equal(piCommandName("/skill:x a b"), "skill:x");
	assert.equal(piCommandName("/review\tsrc"), "review\tsrc");
	assert.equal(piCommandName(" /review"), undefined);
	assert.equal(piCommandName("review"), undefined);
});

test("RUNS_WHILE_BUSY covers every pi command source (pinned by the e2e busy step)", () => {
	assert.deepEqual(Object.keys(RUNS_WHILE_BUSY).sort(), ["extension", "prompt", "skill"]);
});

test("get_commands gives panel actions the builtin source and other refused commands the terminal source", () => {
	const list = remoteCommandList([
		{ name: "rc", description: "Pi Remote: attach this session to the hub", source: "extension" },
		{ name: "review", description: "Review", source: "prompt" },
		{ name: "skill:pdf", source: "skill" },
		{ name: "compact", description: "an extension's compact", source: "extension" },
		{ name: "thinking", description: "an extension's thinking", source: "extension" },
		{ name: "review", description: "dup", source: "prompt" },
		{ name: "rc:1", description: "a second rc", source: "extension" },
	]);
	const names = list.map((c) => c.name);
	assert.equal(new Set(names).size, names.length);
	const by = Object.fromEntries(list.map((c) => [c.name, c]));
	assert.deepEqual(by.review, { name: "review", description: "Review", source: "prompt" });
	assert.deepEqual(by["skill:pdf"], { name: "skill:pdf", description: "", source: "skill" });
	assert.equal(by.compact.source, "builtin");
	assert.equal(by.name.source, "builtin");
	assert.deepEqual(by.rc, { name: "rc", description: "Pi Remote: attach this session to the hub", source: "terminal" });
	assert.equal(by["rc:1"].source, "terminal");
	const builtin = ["compact", "name", "model", "thinking", "tree", "fork", "clone", "new", "resume", "quit", "session", "copy"];
	for (const { name } of TERMINAL_ONLY) assert.equal(by[name].source, builtin.includes(name) ? "builtin" : "terminal", name);
	for (const c of list) assert.ok(typeof c.description === "string");
	// rc is listed even when pi does not list it.
	assert.equal(remoteCommandList([]).find((c) => c.name === "rc")?.source, "terminal");
	assert.deepEqual(REMOTE_BUILTINS.map((c) => c.name).sort(), builtin.sort());
});

test("the hidden rc-tree command (§16.2) is refused as a remote prompt in any form and never listed", () => {
	for (const text of ["/rc-tree abc rewind 1 u1", "  /RC-TREE x", "/rc-tree:2 y", "/rc-tree"]) {
		assert.deepEqual(classifySlashPrompt(text), { kind: "reject", error: "/rc-tree cannot be sent from the panel" }, text);
	}
	assert.deepEqual(classifySlashPrompt("/rc-treehouse"), { kind: "send" });
	const list = remoteCommandList([
		{ name: "rc-tree", description: "internal", source: "extension" },
		{ name: "rc-tree:2", description: "internal", source: "extension" },
		{ name: "other", description: "x", source: "extension" },
	]);
	assert.ok(!list.some((c) => c.name.startsWith("rc-tree")));
	assert.ok(list.some((c) => c.name === "other"));
});
