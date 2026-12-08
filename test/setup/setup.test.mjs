import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { test } from "node:test";
import { agentDir, apply, check, installedPkgDir, loadSpec, readProxyConfig, writeProxyConfig } from "../../lib/setup.mjs";

const spec = loadSpec();
const expectedPackages = ["npm:pi-hermes-memory", "git:github.com/smrinalsingh/pi-setup", "git:github.com/smrinalsingh/pi-droid-ui", "npm:pi-subagents"];
const expectedModel = { defaultProvider: spec.seedSettings.defaultProvider, defaultModel: spec.seedSettings.defaultModel };
const seeded = { theme: "droid", images: { blockImages: false } };
const fakeProxy = { baseUrl: "http://192.0.2.10:8317", apiKey: "fixture" };

function temp(t) {
	const root = fs.mkdtempSync(join(tmpdir(), "pi-setup-unit-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

function linux(t) {
	const home = temp(t);
	const agent = agentDir({ home, env: {}, path: posix });
	const pkg = installedPkgDir(agent, posix);
	const launcher = join(pkg, "bin", "pi-rc");
	const child = join(pkg, "extensions", "cliproxyapi.ts");
	fs.mkdirSync(join(pkg, "bin"), { recursive: true });
	fs.writeFileSync(launcher, "", { mode: 0o700 });
	fs.mkdirSync(join(pkg, "extensions"));
	fs.writeFileSync(child, "");
	const options = { agent, home, env: { PATH: `${home}/.local/bin:/usr/bin` }, platform: "linux", log() {} };
	return {
		options, agent, home, launcher,
		settings: join(agent, "settings.json"), hermes: join(agent, "hermes-memory-config.json"),
		defaults: { llmModelOverride: spec.hermes.llmModelOverride, childExtensionPaths: [child] },
	};
}

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));

test("apply/check: fresh Linux agent without a proxy seeds only general settings and links pi-rc", (t) => {
	const f = linux(t);
	const issues = check(f.options);
	assert.ok(issues.some((line) => line.startsWith("pi-rc link missing")));
	assert.ok(issues.every((line) => !/proxy/i.test(line)));
	apply(f.options);
	assert.deepEqual(read(f.settings), { packages: expectedPackages, ...seeded });
	assert.equal(fs.readlinkSync(join(f.home, ".local", "bin", "pi-rc")), f.launcher);
	assert.ok(!fs.existsSync(f.hermes));
	assert.ok(!fs.existsSync(join(f.agent, "cliproxy.json")));
	assert.deepEqual(check(f.options), []);
});

test("apply/check: fresh Linux agent with local proxy seeds the provider and Hermes overrides", (t) => {
	const f = linux(t);
	writeProxyConfig({ agent: f.agent, ...fakeProxy });
	const file = join(f.agent, "cliproxy.json");
	const prior = fs.statSync(file);
	assert.ok(check(f.options).some((line) => /llmModelOverride differs/.test(line)));
	apply(f.options);
	assert.deepEqual(read(f.settings), { packages: expectedPackages, ...expectedModel, ...seeded });
	assert.deepEqual(read(f.hermes), f.defaults);
	assert.deepEqual(check(f.options), []);
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.equal(fs.statSync(file).mtimeMs, prior.mtimeMs);
});

test("apply/check: fully set-up agent keeps package order, object filters and existing settings byte-for-byte", (t) => {
	const f = linux(t);
	writeProxyConfig({ agent: f.agent, ...fakeProxy });
	apply(f.options);
	const packages = [expectedPackages[1], { source: `${expectedPackages[0]}@1.2.3`, skills: ["keep"] }, ...expectedPackages.slice(2)];
	const settings = JSON.stringify({ packages, defaultProvider: "own", defaultModel: "my-model", theme: "my-theme", images: { blockImages: true } });
	const hermes = JSON.stringify({ ...f.defaults, other: true });
	fs.writeFileSync(f.settings, settings);
	fs.writeFileSync(f.hermes, hermes);
	assert.deepEqual(check(f.options), []);
	assert.deepEqual(apply(f.options), { backupDir: undefined });
	assert.equal(fs.readFileSync(f.settings, "utf8"), settings);
	assert.equal(fs.readFileSync(f.hermes, "utf8"), hermes);
	assert.ok(!fs.existsSync(`${f.settings}.bak-pi-setup`));
	assert.deepEqual(check(f.options), []);
});

test("apply/check: losing cliproxy.json removes the two exact Hermes defaults but preserves other keys", (t) => {
	const f = linux(t);
	writeProxyConfig({ agent: f.agent, ...fakeProxy });
	apply(f.options);
	write(f.hermes, { ...read(f.hermes), other: { mode: "mine" } });
	fs.unlinkSync(join(f.agent, "cliproxy.json"));
	assert.deepEqual(check(f.options), ["hermes-memory-config.json: llmModelOverride differs", "hermes-memory-config.json: childExtensionPaths differs"]);
	apply(f.options);
	assert.deepEqual(read(f.hermes), { other: { mode: "mine" } });
	assert.deepEqual(read(f.settings), { packages: expectedPackages, ...expectedModel, ...seeded });
	assert.deepEqual(check(f.options), []);
});

test("apply/check: opting out preserves non-default Hermes overrides and custom child paths", (t) => {
	const f = linux(t);
	const extra = join(f.home, "my-child.ts");
	fs.writeFileSync(extra, "");
	const custom = { llmModelOverride: ["own/model"], childExtensionPaths: [...f.defaults.childExtensionPaths, "~/my-child.ts"] };
	write(f.hermes, custom);
	apply(f.options);
	assert.deepEqual(read(f.hermes), custom);
	assert.deepEqual(check(f.options), []);
});

test("apply/check: --force-settings on a non-proxy machine keeps provider settings and resets theme/images", (t) => {
	const f = linux(t);
	const options = { ...f.options, forceSettings: true };
	apply(options);
	assert.deepEqual(read(f.settings), { packages: expectedPackages, ...seeded });
	const provider = { defaultProvider: "own", defaultModel: "own-model" };
	write(f.settings, { ...read(f.settings), ...provider, theme: "mine", images: { blockImages: true } });
	apply(options);
	assert.deepEqual(read(f.settings), { packages: expectedPackages, ...seeded, ...provider });
	assert.deepEqual(check(options), []);
});

test("apply/check on injected win32 paths: native Hermes extension, tilde expansion, flat legacy backup, no pi-rc", (t) => {
	const disk = temp(t);
	const home = "C:\\Users\\Test User";
	const env = { PI_CODING_AGENT_DIR: "~\\pi profiles\\agent" };
	const agent = "C:\\Users\\Test User\\pi profiles\\agent";
	const pkg = installedPkgDir(agent, win32);
	const native = (p) => join(disk, ...win32.relative("C:\\", p).split("\\"));
	const winFs = Object.fromEntries(["existsSync", "mkdirSync", "readFileSync", "writeFileSync", "chmodSync", "cpSync", "renameSync"].map((fn) => [fn,
		(p, ...args) => fs[fn](native(p), ...(["renameSync", "cpSync"].includes(fn) ? [native(args[0]), ...args.slice(1)] : args)),
	]));
	const log = [];
	const options = { platform: "win32", path: win32, home, env, fs: winFs, log: (line) => log.push(line) };
	assert.equal(agentDir(options), agent);
	assert.equal(agentDir({ ...options, env: { PI_CODING_AGENT_DIR: "~/pi profiles/agent" } }), agent);
	const child = win32.join(pkg, "extensions", "cliproxyapi.ts");
	const loose = win32.join(agent, "extensions", "cliproxyapi.ts");
	for (const file of [loose, child]) {
		winFs.mkdirSync(win32.dirname(file), { recursive: true });
		winFs.writeFileSync(file, "fixture");
	}
	winFs.writeFileSync(win32.join(agent, "cliproxy.json"), JSON.stringify(fakeProxy));
	assert.ok(check(options).some((line) => line.startsWith("legacy copy")));
	const { backupDir } = apply(options);
	assert.ok(backupDir.startsWith(win32.join(agent, "backups")));
	assert.equal(winFs.readFileSync(win32.join(backupDir, "extensions__cliproxyapi.ts"), "utf8"), "fixture");
	assert.ok(!winFs.existsSync(loose));
	const hermesFile = win32.join(agent, "hermes-memory-config.json");
	assert.deepEqual(read(native(hermesFile)).childExtensionPaths, [child]);
	assert.ok(log.every((line) => !line.includes("pi-rc")));
	assert.deepEqual(check(options), []);
	fs.unlinkSync(native(win32.join(agent, "cliproxy.json")));
	const userChild = "~\\pi profiles\\agent\\extensions\\custom.ts";
	winFs.writeFileSync(win32.join(agent, "extensions", "custom.ts"), "");
	write(native(hermesFile), { childExtensionPaths: [userChild] });
	apply(options);
	assert.deepEqual(read(native(hermesFile)).childExtensionPaths, [userChild]);
	assert.deepEqual(check(options), []);
});

test("readProxyConfig rejects controls in file fields and environment overrides without quoting the value", (t) => {
	const agent = temp(t);
	const file = join(agent, "cliproxy.json");
	for (const [field, override, value] of [
		["apiKey", "CLIPROXY_API_KEY", "\tfixture\nsecret"],
		["baseUrl", "CLIPROXY_BASE_URL", "https://proxy.example\u007f"],
	]) {
		for (const source of ["file", "env"]) {
			write(file, source === "file" ? { ...fakeProxy, [field]: value } : fakeProxy);
			const { config, issue } = readProxyConfig(agent, { env: source === "env" ? { [override]: value } : {} });
			assert.equal(config, undefined);
			assert.ok(issue?.includes(field) && issue.includes(file));
			assert.ok(!issue.includes(value.trim()) && !issue.includes("secret") && !issue.includes("https://"));
		}
	}
});

test("writeProxyConfig replaces a 0644 destination with a closed, exclusive 0600 file", { skip: process.platform === "win32" }, (t) => {
	const agent = temp(t);
	const file = join(agent, "cliproxy.json");
	const old = { baseUrl: fakeProxy.baseUrl };
	write(file, old);
	fs.chmodSync(file, 0o644);
	let opened, closed = false, renames = 0;
	const io = {
		...fs,
		openSync(tmp, flags, mode) {
			assert.equal(flags, "wx");
			assert.equal(mode, 0o600);
			assert.equal(fs.existsSync(tmp), false);
			opened = fs.openSync(tmp, flags, mode);
			assert.equal(fs.fstatSync(opened).mode & 0o777, 0o600);
			return opened;
		},
		writeFileSync(fd, ...args) {
			assert.equal(fd, opened);
			assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);
			fs.writeFileSync(fd, ...args);
		},
		closeSync(fd) { fs.closeSync(fd); closed = true; },
		renameSync(tmp, dest) {
			renames++;
			assert.equal(dest, file);
			assert.equal(closed, true);
			assert.equal(fs.statSync(tmp).mode & 0o777, 0o600);
			assert.deepEqual(read(tmp), fakeProxy);
			assert.deepEqual(read(dest), old);
			fs.renameSync(tmp, dest);
		},
	};
	writeProxyConfig({ agent, ...fakeProxy, fs: io });
	assert.equal(renames, 1);
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	assert.deepEqual(read(file), fakeProxy);
	assert.deepEqual(fs.readdirSync(agent), ["cliproxy.json"]);
});

test("writeProxyConfig removes its temp on write or rename failure without replacing the destination", (t) => {
	const agent = temp(t);
	const file = join(agent, "cliproxy.json");
	write(file, { baseUrl: fakeProxy.baseUrl });
	for (const name of ["writeFileSync", "renameSync"]) {
		const fail = new Error(`${name} failed`);
		const io = { ...fs, [name](...args) {
			if (name === "writeFileSync") fs.writeFileSync(...args);
			throw fail;
		} };
		assert.throws(() => writeProxyConfig({ agent, ...fakeProxy, fs: io }), (err) => err === fail);
		assert.deepEqual(fs.readdirSync(agent), ["cliproxy.json"]);
		assert.deepEqual(read(file), { baseUrl: fakeProxy.baseUrl });
	}
});

test("apply/check do not fall back to a usable default proxy for an incomplete effective file", (t) => {
	const f = linux(t);
	writeProxyConfig({ agent: f.agent, ...fakeProxy });
	const agent = join(f.home, "other-agent");
	const options = { ...f.options, agent, platform: "win32", path: posix };
	mkdirSync(agent);
	for (const proxy of [{ baseUrl: fakeProxy.baseUrl }, { apiKey: "other-key" }]) {
		write(join(agent, "cliproxy.json"), proxy);
		apply(options);
		assert.deepEqual(read(join(agent, "settings.json")), { packages: expectedPackages, ...seeded });
		assert.equal(fs.existsSync(join(agent, "hermes-memory-config.json")), false);
		assert.deepEqual(check(options), []);
	}
});

test("Windows install docs give the cmd shim, proxy fallback rule, and Windows file permission limit", () => {
	for (const path of ["../../README.md", "../../skills/pi-setup-release/SKILL.md"]) {
		const text = fs.readFileSync(new URL(path, import.meta.url), "utf8");
		assert.match(text, /policy blocks `pi\.ps1`[^\n]*`pi\.cmd install git:github\.com\/smrinalsingh\/pi-setup`/);
		assert.match(text, /Setup looks only at the agent directory in use, while a pi started\s+with another agent directory on a machine that has the default file still gets the provider/);
	}
	const readme = fs.readFileSync(new URL("../../README.md", import.meta.url), "utf8");
	assert.match(readme.split("### Windows\n")[1]?.split("\n## ")[0], /protected only\s+by the profile folder's permissions/);
});

test("readProxyConfig: only both local fields opt in; environment can override an opted-in file", (t) => {
	const agent = temp(t);
	const env = { CLIPROXY_BASE_URL: "https://proxy.example/v1/", CLIPROXY_API_KEY: "fixture-override" };
	assert.deepEqual(readProxyConfig(agent, { env }), {});
	write(join(agent, "cliproxy.json"), { apiKey: fakeProxy.apiKey, baseUrl: " " });
	assert.match(readProxyConfig(agent, { env }).issue, /baseUrl in .*cliproxy\.json$/);
	write(join(agent, "cliproxy.json"), fakeProxy);
	assert.deepEqual(readProxyConfig(agent, { env }).config, { baseUrl: "https://proxy.example", apiKey: env.CLIPROXY_API_KEY });
});

test("readProxyConfig: with a home, a non-default agent directory without a key uses the default one's file in place", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-setup-proxy-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home"), agent = join(root, "throwaway"), def = join(home, ".pi", "agent");
	mkdirSync(def, { recursive: true }); mkdirSync(agent);
	writeFileSync(join(def, "cliproxy.json"), JSON.stringify({ apiKey: "home-key", baseUrl: "https://home.example/v1/" }));
	assert.deepEqual(readProxyConfig(agent, { env: {} }), {}, "setup itself never looks outside the agent directory");
	assert.deepEqual(readProxyConfig(agent, { env: {}, home }).config, { apiKey: "home-key", baseUrl: "https://home.example" });
	writeFileSync(join(agent, "cliproxy.json"), JSON.stringify({ apiKey: "own-key", baseUrl: "https://own.example" }));
	assert.equal(readProxyConfig(agent, { env: {}, home }).config.apiKey, "own-key", "the agent directory's own file wins");
	assert.deepEqual(readProxyConfig(def, { env: {}, home }).config.apiKey, "home-key");
	assert.deepEqual(readProxyConfig(agent, { env: {}, home: join(root, "nobody") }).config.apiKey, "own-key");
});
