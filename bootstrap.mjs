#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import nodePath from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { agentDir, formatBootstrapCommand, installedPkgDir, loadSpec, pkgId, readProxyConfig, writeProxyConfig } from "./lib/setup.mjs";

const PRIMARY_PACKAGE = "git:github.com/smrinalsingh/pi-setup";

function envValue(env, name, platform) {
	const key = platform === "win32" ? Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase()) : name;
	return env[key];
}

export function findCommand(name, {
	platform = process.platform, path = platform === "win32" ? nodePath.win32 : nodePath.posix,
	env = process.env, fs = nodeFs,
} = {}) {
	const windows = platform === "win32";
	const suffixes = windows ? (envValue(env, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD").split(path.delimiter) : [""];
	for (let dir of (envValue(env, "PATH", platform) ?? "").split(path.delimiter)) {
		if (windows) dir = dir.replace(/^"(.*)"$/, "$1");
		if (!dir) continue;
		for (const suffix of suffixes) {
			if (windows && !/^\.(?:com|exe|bat|cmd)$/i.test(suffix)) continue;
			const file = path.resolve(dir, name + suffix);
			try {
				if (!fs.statSync(file).isFile()) continue;
				if (!windows) fs.accessSync(file, fs.constants.X_OK);
				return file;
			} catch { /* keep searching PATH */ }
		}
	}
}

export function commandInvocation(executable, args, { platform = process.platform, env = process.env } = {}) {
	if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(executable)) return { executable, args, options: { env } };
	// A batch file is not executable directly. Only the fixed bootstrap tokens may go
	// through cmd (a shim can parse them again via %*). The quoted path expands once.
	if (/["\r\n]/.test(executable) || args.some((arg) => !/^[a-z0-9_@:/.-]+$/i.test(arg))) {
		throw new Error("Unsupported argument for a Windows command shim");
	}
	const command = `""%PI_SETUP_CMD_SHIM%"${args.length ? ` ${args.join(" ")}` : ""}"`;
	return {
		executable: envValue(env, "ComSpec", platform) || nodePath.win32.join(envValue(env, "SystemRoot", platform) || "C:\\Windows", "System32", "cmd.exe"),
		args: ["/d", "/e:on", "/v:off", "/s", "/c", command],
		options: { env: { ...env, PI_SETUP_CMD_SHIM: executable }, windowsVerbatimArguments: true },
	};
}

function requireInstalledCheckout(agent, checkout, platform, path, fs) {
	const canonical = (dir) => {
		try {
			return fs.realpathSync.native(dir);
		} catch (err) {
			if (err.code === "ENOENT" || err.code === "ENOTDIR") return dir;
			throw err;
		}
	};
	const pkg = installedPkgDir(agent, path);
	if (path.relative(canonical(pkg), canonical(checkout))) {
		const command = formatBootstrapCommand(path.join(pkg, "bootstrap.mjs"), platform);
		throw new Error(`Run from pi's installed checkout: first pi install ${PRIMARY_PACKAGE}; then ${command}`);
	}
	return pkg;
}

export function bootstrapPlan({
	packages, agent, checkout, argv = [], hasProxy = false, platform = process.platform,
	path = platform === "win32" ? nodePath.win32 : nodePath.posix, fs = nodeFs,
}) {
	const pkg = requireInstalledCheckout(agent, checkout, platform, path, fs);
	for (const flag of argv) {
		if (flag !== "--force-settings" && flag !== "--proxy") throw new Error("usage: node bootstrap.mjs [--proxy] [--force-settings]");
	}
	const setup = path.join(pkg, "lib", "setup.mjs");
	const force = argv.includes("--force-settings") ? ["--force-settings"] : [];
	return {
		required: ["pi", "git", "gh", "node"],
		steps: [
			{ command: "gh", args: ["auth", "status"], quiet: true, failure: "run 'gh auth login' first" },
			{ command: "gh", args: ["auth", "setup-git"] },
			...packages.filter((p) => pkgId(p) !== PRIMARY_PACKAGE).map((p) => ({ command: "pi", args: ["install", p] })),
			...(argv.includes("--proxy") && !hasProxy ? [{ promptProxy: true }] : []),
			{ command: "node", args: [setup, "apply", ...force] },
			{ command: "node", args: [setup, "check"] },
			{ command: "pi", args: ["list"] },
		],
	};
}

async function promptLine(label, secret = false) {
	const input = process.stdin;
	if (!input.isTTY || !process.stderr.isTTY) throw new Error("--proxy requires an interactive terminal");
	const output = secret ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stderr;
	const rl = createInterface({ input, output, terminal: true, historySize: 0 });
	try {
		return await new Promise((resolve, reject) => {
			rl.once("close", () => reject(new Error("Proxy setup cancelled")));
			rl.once("SIGINT", () => rl.close());
			if (secret) process.stderr.write(label);
			rl.question(secret ? "" : label, (answer) => resolve(answer.trim()));
		});
	} finally {
		rl.close();
		if (secret) process.stderr.write("\n");
	}
}

async function configureProxy(agent) {
	const baseUrl = await promptLine("CLIProxy base URL: ");
	let url;
	try { url = new URL(baseUrl); } catch { /* validated below without printing the input */ }
	if (!/^https?:\/\//i.test(baseUrl) || !url || !["http:", "https:"].includes(url.protocol)) {
		throw new Error("Enter an absolute http:// or https:// CLIProxy base URL");
	}
	const apiKey = await promptLine("CLIProxy API key: ", true);
	if (!apiKey) throw new Error("No API key entered; re-run bootstrap when you have it");
	writeProxyConfig({ agent, baseUrl, apiKey });
}

async function main(argv) {
	const agent = nodePath.resolve(agentDir());
	const checkout = nodePath.dirname(fileURLToPath(import.meta.url));
	const pkg = requireInstalledCheckout(agent, checkout, process.platform, nodePath, nodeFs);
	const plan = bootstrapPlan({ packages: loadSpec(pkg).packages, agent, checkout, argv, hasProxy: !!readProxyConfig(agent).config });
	const commands = new Map(plan.required.map((c) => {
		const file = findCommand(c);
		if (!file) throw new Error(`'${c}' not found on PATH`);
		return [c, file];
	}));
	const env = { ...process.env, PI_CODING_AGENT_DIR: agent };
	for (const step of plan.steps) {
		if (step.promptProxy) {
			await configureProxy(agent);
			continue;
		}
		const file = step.command === "node" ? process.execPath : commands.get(step.command);
		const { executable, args, options } = commandInvocation(file, step.args, { env });
		const result = spawnSync(executable, args, { ...options, stdio: step.quiet ? "ignore" : "inherit" });
		if (result.error) throw result.error;
		if (result.status !== 0) throw new Error(step.failure ?? `${step.command} ${step.args.join(" ")} failed (${result.signal ?? result.status})`);
	}
	console.log("Done. Start pi. Future updates show as 'Package Updates Available' -> pi update --extensions");
}

if (import.meta.main ?? (process.argv[1] && !nodePath.relative(process.argv[1], fileURLToPath(import.meta.url)))) {
	main(process.argv.slice(2)).catch((err) => {
		console.error(`pi-setup: ${err.message}`);
		process.exitCode = 1;
	});
}
