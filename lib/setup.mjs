// Shared by bootstrap.mjs and the setup and proxy extensions.
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const REPO_DIR = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), "..");

function expandHome(p, home, path) {
	if (p === "~") return home;
	if (p.startsWith("~/") || (path.sep === "\\" && p.startsWith("~\\"))) return path.join(home, p.slice(2));
	return p;
}

export function agentDir({ env = process.env, home = homedir(), path = nodePath } = {}) {
	const dir = env.PI_CODING_AGENT_DIR;
	return dir ? path.normalize(expandHome(dir, home, path)) : path.join(home, ".pi", "agent");
}

/** Where pi keeps the git-installed copy of this package (what pi actually loads). */
export function installedPkgDir(agent = agentDir(), path = nodePath) {
	return path.join(agent, "git", "github.com", "smrinalsingh", "pi-setup");
}

export function formatBootstrapCommand(file, platform = process.platform) {
	return `node '${file.replaceAll("'", platform === "win32" ? "''" : "'\\''")}'`;
}

export function loadSpec(repo = REPO_DIR) {
	return JSON.parse(nodeFs.readFileSync(nodePath.join(repo, "config", "setup.json"), "utf8"));
}

function readJson(fs, file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) ?? {};
	} catch {
		return {};
	}
}

function writeJson(fs, path, file, data) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

const nonblank = (v) => typeof v === "string" && v.trim() ? v.trim() : undefined;
const hasControl = (v) => typeof v === "string" && /\p{Cc}/u.test(v);

function proxyKeyRedactor(apiKey, fileKey) {
	const keys = [...new Set([apiKey, fileKey])].sort((a, b) => b.length - a.length);
	const pattern = new RegExp(keys.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
	return (text) => text.replace(pattern, "[key]");
}

/**
 * The file is the opt-in; environment overrides only apply after both file fields are set.
 * `home` (extensions pass it, setup does not): if the effective directory has no key of its own,
 * read the machine's default `<home>/.pi/agent/cliproxy.json` in place.
 */
export function readProxyConfig(agent, { path = nodePath, fs = nodeFs, env = process.env, home } = {}) {
	const local = path.join(agent, "cliproxy.json");
	const fallback = home ? path.join(home, ".pi", "agent", "cliproxy.json") : local;
	for (const file of new Set([local, fallback])) {
		const raw = readJson(fs, file);
		for (const field of ["apiKey", "baseUrl"]) {
			if (hasControl(raw[field])) return { issue: `CLIProxy: ${field} in ${file} contains a control character` };
		}
		const key = nonblank(raw.apiKey);
		if (!key) continue;
		const url = nonblank(raw.baseUrl);
		if (!url) return { issue: `CLIProxy: set baseUrl in ${file}` };
		for (const [field, override] of [["apiKey", "CLIPROXY_API_KEY"], ["baseUrl", "CLIPROXY_BASE_URL"]]) {
			if (hasControl(env[override])) return { issue: `CLIProxy: ${override} (overrides ${field} in ${file}) contains a control character` };
		}
		const apiKey = nonblank(env.CLIPROXY_API_KEY) ?? key;
		const baseUrl = (nonblank(env.CLIPROXY_BASE_URL) ?? url).replace(/\/+$/, "").replace(/\/v1$/, "");
		return { config: { apiKey, baseUrl }, redact: proxyKeyRedactor(apiKey, key) };
	}
	return {};
}

const pkgSource = (p) => (typeof p === "string" ? p : p?.source);
// Same identity rules as pi: git by host/path without ref, npm by name.
export function pkgId(source) {
	const s = String(source);
	if (s.startsWith("npm:")) {
		const name = s.slice(4);
		const at = name.indexOf("@", name.startsWith("@") ? 1 : 0);
		return `npm:${at > 0 ? name.slice(0, at) : name}`;
	}
	if (s.startsWith("git:") || /^https?:\/\//.test(s)) {
		return `git:${s.replace(/^git:|^https?:\/\//, "").replace(/@[^/]*$/, "").replace(/\.git$/, "")}`;
	}
	return s;
}

function hermesWanted(spec, agent, path, hermes, proxy) {
	const wanted = { ...hermes };
	for (const [k, raw] of Object.entries(spec.hermes ?? {})) {
		const value = k === "childExtensionPaths"
			? raw.map((p) => path.normalize(p.replaceAll("{{PKG}}", () => installedPkgDir(agent, path))))
			: raw;
		if (proxy) wanted[k] = value;
		else if (isDeepStrictEqual(wanted[k], value)) delete wanted[k];
	}
	return wanted;
}

// pi install doesn't put package bins on PATH. Link the checkout pathname, never a release or a copy.
function piRcLink(agent, home, path, fs, create = false) {
	const link = path.join(home, ".local", "bin", "pi-rc");
	const target = path.join(installedPkgDir(agent, path), "bin", "pi-rc");
	const unusable = `pi-rc package launcher is not an executable regular file: ${target}`;
	let executable = false;
	try { fs.accessSync(target, fs.constants.X_OK); executable = fs.statSync(target).isFile(); } catch { /* missing or inaccessible */ }
	try {
		if (path.resolve(path.dirname(link), fs.readlinkSync(link)) === path.resolve(target)) return executable ? undefined : unusable;
	} catch (err) {
		if (err.code === "ENOENT") {
			if (!create) return `pi-rc link missing: ${link}`;
			if (!executable) return unusable;
			fs.mkdirSync(path.dirname(link), { recursive: true });
			fs.symlinkSync(path.resolve(target), link);
			return;
		}
		if (err.code !== "EINVAL") throw err;
	}
	return `expected ${link} to link to ${target}; not replacing an existing file or link`;
}

function setupContext({
	platform = process.platform, path = platform === "win32" ? nodePath.win32 : nodePath.posix,
	fs = nodeFs, home = homedir(), env = process.env, agent = agentDir({ path, home, env }), spec = loadSpec(),
} = {}) {
	return { platform, path, fs, home, env, agent, spec, proxy: !!readProxyConfig(agent, { path, fs, env }).config };
}

/** Returns a list of human-readable problems. Empty list = in sync. */
export function check(options) {
	const { platform, path, fs, home, agent, spec, proxy } = setupContext(options);
	const linkIssue = platform === "linux" ? piRcLink(agent, home, path, fs) : undefined;
	const issues = linkIssue ? [linkIssue] : [];
	const settings = readJson(fs, path.join(agent, "settings.json"));
	const have = new Set((settings.packages ?? []).map(pkgSource).map(pkgId));
	for (const p of spec.packages) if (!have.has(pkgId(p))) issues.push(`package missing: ${p}`);
	for (const p of spec.legacyPackages ?? [])
		if ((settings.packages ?? []).map(pkgSource).includes(p)) issues.push(`legacy local package still listed: ${p}`);
	for (const f of spec.legacyFiles ?? []) if (fs.existsSync(path.join(agent, f))) issues.push(`legacy copy would load twice: ${path.join(agent, f)}`);

	const hermes = readJson(fs, path.join(agent, "hermes-memory-config.json"));
	const wanted = hermesWanted(spec, agent, path, hermes, proxy);
	for (const k of Object.keys(spec.hermes ?? {})) {
		if (!isDeepStrictEqual(hermes[k], wanted[k])) issues.push(`hermes-memory-config.json: ${k} differs`);
	}
	for (const p of (proxy ? hermes : wanted).childExtensionPaths ?? [])
		if (!fs.existsSync(expandHome(p, home, path))) issues.push(`hermes childExtensionPaths entry not found: ${p}`);
	return issues;
}

/** Applies config/setup.json to the agent dir. Does not run `pi install`; bootstrap.mjs does that first. */
export function apply({ forceSettings = false, log = console.log, ...options } = {}) {
	const { platform, path, fs, home, env, agent, spec, proxy } = setupContext(options);
	if (platform === "linux") {
		const linkIssue = piRcLink(agent, home, path, fs, true);
		if (linkIssue) throw Error(linkIssue);
		const bin = path.join(home, ".local", "bin");
		log(`  pi-rc linked in ${bin}`);
		if (!(env.PATH ?? "").split(path.delimiter).includes(bin)) log('  To use pi-rc in your shell: export PATH="$PATH:$HOME/.local/bin"');
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	const backupDir = path.join(agent, "backups", `pi-setup-${stamp}`);
	const backup = (src) => {
		fs.mkdirSync(backupDir, { recursive: true });
		const dest = path.join(backupDir, path.relative(agent, src).split(path.sep).join("__"));
		fs.renameSync(src, dest);
		log(`  moved ${src} -> ${dest}`);
	};

	const file = path.join(agent, "settings.json");
	const original = readJson(fs, file);
	const settings = { ...original };
	const pkgs = (settings.packages ?? []).filter((p) => {
		const legacy = (spec.legacyPackages ?? []).includes(pkgSource(p));
		if (legacy) log(`  removed legacy package entry ${pkgSource(p)}`);
		return !legacy;
	});
	const have = new Set(pkgs.map(pkgSource).map(pkgId));
	for (const p of spec.packages) if (!have.has(pkgId(p))) (pkgs.push(p), log(`  added package ${p}`));
	settings.packages = pkgs;
	for (const [k, v] of Object.entries(spec.seedSettings ?? {})) {
		if (!proxy && (k === "defaultProvider" || k === "defaultModel")) continue;
		if ((forceSettings || settings[k] === undefined) && !isDeepStrictEqual(settings[k], v)) {
			log(`  set ${k} = ${JSON.stringify(v)}`);
			settings[k] = v;
		}
	}
	if (!isDeepStrictEqual(original, settings)) {
		if (fs.existsSync(file)) fs.cpSync(file, `${file}.bak-pi-setup`);
		writeJson(fs, path, file, settings);
	}

	const hfile = path.join(agent, "hermes-memory-config.json");
	const hermes = readJson(fs, hfile);
	const wanted = hermesWanted(spec, agent, path, hermes, proxy);
	if (!isDeepStrictEqual(hermes, wanted)) {
		writeJson(fs, path, hfile, wanted);
		log(`  wrote ${hfile}`);
	}

	// Loose copies that the package now provides.
	for (const f of spec.legacyFiles ?? []) if (fs.existsSync(path.join(agent, f))) backup(path.join(agent, f));
	return { backupDir: fs.existsSync(backupDir) ? backupDir : undefined };
}

export function writeProxyConfig({ agent = agentDir(), baseUrl, apiKey, fs = nodeFs }) {
	fs.mkdirSync(agent, { recursive: true });
	const file = nodePath.join(agent, "cliproxy.json");
	const tmp = `${file}.${randomUUID()}.tmp`;
	const fd = fs.openSync(tmp, "wx", 0o600);
	let renamed = false;
	try {
		try {
			fs.writeFileSync(fd, JSON.stringify({ baseUrl, apiKey }, null, 2) + "\n");
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(tmp, file);
		renamed = true;
	} finally {
		if (!renamed) fs.rmSync(tmp, { force: true });
	}
}

// CLI: node lib/setup.mjs check|apply [--force-settings]
if (import.meta.main ?? (process.argv[1] && !nodePath.relative(process.argv[1], fileURLToPath(import.meta.url)))) {
	const [cmd, ...rest] = process.argv.slice(2);
	if (cmd === "apply") {
		apply({ forceSettings: rest.includes("--force-settings") });
	} else if (cmd === "check") {
		const issues = check();
		if (issues.length) {
			for (const i of issues) console.log(`  ✗ ${i}`);
			process.exitCode = 1;
		} else console.log("  ✓ pi-setup in sync");
	} else {
		console.error("usage: node lib/setup.mjs check | apply [--force-settings]");
		process.exitCode = 2;
	}
}
