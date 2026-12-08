import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { test } from "node:test";
import { bootstrapPlan, commandInvocation, findCommand } from "../../bootstrap.mjs";
import { installedPkgDir, loadSpec } from "../../lib/setup.mjs";

const packages = loadSpec().packages;
const commands = (plan) => plan.steps.map(({ command, args, promptProxy }) => promptProxy ? ["promptProxy"] : [command, ...args]);
const install = [
	["gh", "auth", "status"],
	["gh", "auth", "setup-git"],
	["pi", "install", "npm:pi-hermes-memory"],
	["pi", "install", "git:github.com/smrinalsingh/pi-droid-ui"],
	["pi", "install", "npm:pi-subagents"],
];

test("bootstrapPlan: Linux skips the installed primary and installs companions in config order before apply/check/list", () => {
	const agent = "/home/example/.pi/agent";
	const checkout = `${agent}/git/github.com/smrinalsingh/pi-setup`;
	const plan = bootstrapPlan({ packages, agent, checkout, platform: "linux" });
	const setup = `${checkout}/lib/setup.mjs`;
	assert.deepEqual(plan.required, ["pi", "git", "gh", "node"]);
	assert.equal(plan.steps[0].quiet, true);
	assert.deepEqual(commands(plan), [...install, ["node", setup, "apply"], ["node", setup, "check"], ["pi", "list"]]);
});

test("bootstrapPlan: Windows uses native paths; proxy provisioning precedes apply and is skipped if usable", () => {
	const agent = "C:\\Users\\Test User\\.pi\\agent";
	const checkout = `${agent}\\git\\github.com\\smrinalsingh\\pi-setup`;
	const setup = `${checkout}\\lib\\setup.mjs`;
	const opts = { packages, agent, checkout, platform: "win32", path: win32, argv: ["--proxy", "--force-settings"] };
	const tail = [["node", setup, "apply", "--force-settings"], ["node", setup, "check"], ["pi", "list"]];
	assert.deepEqual(commands(bootstrapPlan(opts)), [...install, ["promptProxy"], ...tail]);
	assert.deepEqual(commands(bootstrapPlan({ ...opts, hasProxy: true })), [...install, ...tail]);
	assert.deepEqual(commands(bootstrapPlan({ ...opts, argv: ["--force-settings"] })), [...install, ...tail]);
});

test("bootstrapPlan rejects an independent clone and gives the two installed-checkout commands", () => {
	assert.throws(() => bootstrapPlan({
		packages, agent: "C:\\Users\\Test User\\.pi\\agent", checkout: "C:\\Projects\\pi-setup", platform: "win32",
	}), { message: "Run from pi's installed checkout: first pi install git:github.com/smrinalsingh/pi-setup; then node 'C:\\Users\\Test User\\.pi\\agent\\git\\github.com\\smrinalsingh\\pi-setup\\bootstrap.mjs'" });
});

test("bootstrapPlan: native realpath accepts a Windows short alias but rejects a distinct checkout", () => {
	const agent = "C:\\Users\\TESTUS~1\\.pi\\agent";
	const pkg = installedPkgDir(agent, win32);
	const checkout = pkg.replace("TESTUS~1", "Test User");
	const independent = "C:\\Projects\\pi-setup";
	const paths = [];
	const fs = { realpathSync: { native(file) {
		paths.push(file);
		return file === pkg ? checkout : file;
	} } };
	const opts = { packages, agent, platform: "win32", path: win32, fs };
	assert.ok(bootstrapPlan({ ...opts, checkout }).steps.length > 0);
	assert.deepEqual(paths, [pkg, checkout]);
	assert.throws(() => bootstrapPlan({ ...opts, checkout: independent }), /installed checkout/);
});

test("bootstrapPlan: the installed directory may be reached through a POSIX symlink", { skip: process.platform === "win32" }, (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-bootstrap-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agent = join(root, "agent");
	const pkg = installedPkgDir(agent);
	mkdirSync(pkg, { recursive: true });
	const checkout = join(root, "alias");
	symlinkSync(pkg, checkout, "dir");
	assert.ok(bootstrapPlan({ packages, agent, checkout }).steps.length > 0);
});

test("findCommand: Windows accepts Path/PATHEXT casing, quoted spaces and .cmd/.exe entries", () => {
	const env = { Path: '"C:\\Program Files\\pi";C:\\Tools', pathExt: ".exe;.cmd" };
	const files = ["C:\\Program Files\\pi\\pi.cmd", "C:\\Tools\\gh.cmd", "C:\\Tools\\git.exe", "C:\\Tools\\node.exe"];
	const fs = { statSync: (file) => ({ isFile: () => files.includes(file) }) };
	const opts = { platform: "win32", path: win32, fs, env };
	assert.deepEqual(["pi", "gh", "git", "node"].map((name) => findCommand(name, opts)), files);
	assert.equal(findCommand("missing", opts), undefined);
});

test("commandInvocation: native binaries take argv unchanged; Windows batch shims use cmd safely", () => {
	const env = { COMSPEC: "C:\\Windows\\System32\\cmd.exe" };
	const opts = { platform: "win32", env };
	const native = "C:\\Program Files\\nodejs\\node.exe";
	const shellArgs = ["install", "git:github.com/smrinalsingh/pi-setup"];
	const nodeArgs = ["C:\\Users\\Test User\\setup.mjs", "check"];
	assert.deepEqual(commandInvocation(native, nodeArgs, opts), { executable: native, args: nodeArgs, options: { env } });
	const shim = "C:\\Test %profile% & tools\\pi.CMD";
	assert.deepEqual(commandInvocation(shim, shellArgs, opts), {
		executable: env.COMSPEC,
		args: ["/d", "/e:on", "/v:off", "/s", "/c", '""%PI_SETUP_CMD_SHIM%" install git:github.com/smrinalsingh/pi-setup"'],
		options: { env: { ...env, PI_SETUP_CMD_SHIM: shim }, windowsVerbatimArguments: true },
	});
	assert.throws(() => commandInvocation(shim, ["a&b"], opts), /Unsupported argument/);
	assert.deepEqual(commandInvocation("/usr/local/bin/pi", shellArgs, { platform: "linux", env }), {
		executable: "/usr/local/bin/pi", args: shellArgs, options: { env },
	});
});
