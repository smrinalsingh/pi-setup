// Real pi through the owner's proxy. Private tmux and fixtures; no desktop clipboard.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { solidPng } from "./fixtures.ts";

const root = resolve(import.meta.dirname, "../..");
const model = "cliproxy/claude-haiku-4-5-20251001";
class ScenarioError extends Error {}
const check = (condition, label) => { if (!condition) throw new ScenarioError(label); };

async function until(fn, label, ms) {
	const deadline = Date.now() + ms;
	do {
		const result = await fn();
		if (result) return result;
		await delay(80);
	} while (Date.now() < deadline);
	throw new ScenarioError(`${label} timed out`);
}

async function readTurn(agent) {
	const sessions = join(agent, "sessions");
	if (!existsSync(sessions)) return;
	const files = readdirSync(sessions, { recursive: true }).filter(name => name.endsWith(".jsonl"));
	if (!files.length) return;
	check(files.length === 1, "expected one throwaway session");
	const users = [], assistants = [];
	for await (const line of createInterface({ input: createReadStream(join(sessions, files[0])) })) {
		let entry;
		try { entry = JSON.parse(line); } catch { return; } // Writer may be mid-entry.
		if (entry.type === "message" && entry.message.role === "user") users.push(entry.message);
		if (entry.type === "message" && entry.message.role === "assistant") assistants.push(entry.message);
	}
	if (assistants.length) return { users, assistants };
}

async function scenario(route) {
	const start = performance.now();
	const sandbox = mkdtempSync(join(tmpdir(), "image-paste-e2e-"));
	const agent = join(sandbox, "agent"), cwd = join(sandbox, "cwd"), bin = join(sandbox, "bin");
	const redPath = join(cwd, "red image.png"), bluePath = join(cwd, "blue image.png");
	const red = solidPng(255, 0, 0), blue = solidPng(0, 0, 255);
	const colours = route === "ordered" ? ["red", "blue"] : [route === "path" ? "red" : "blue"];
	const question = route === "ordered" ? "what colours are these images in order? " : "what colour is this image? ";
	const markers = colours.map((_, index) => `[Image ${index + 1}]`).join(" ");
	const socket = `image-paste-${randomUUID().slice(0, 8)}`;
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
		!name.startsWith("PI_RC") && !name.startsWith("PI_SUBAGENT") && !["TMUX", "TMUX_PANE", "DISPLAY"].includes(name)));
	Object.assign(env, { PI_CODING_AGENT_DIR: agent, PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", TMUX_TMPDIR: sandbox,
		WAYLAND_DISPLAY: "image-paste-test-only", PATH: `${bin}:${env.PATH}`, IMAGE_PASTE_TEST_PNG: bluePath });
	const tmux = (...args) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args],
		{ env, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000 });
	try {
		for (const dir of [agent, cwd, bin]) mkdirSync(dir);
		writeFileSync(redPath, red);
		writeFileSync(bluePath, blue);
		writeFileSync(join(agent, "settings.json"), JSON.stringify({ compaction: { enabled: false }, cacheWarming: "off",
			retry: { enabled: false, provider: { maxRetries: 0 } } }));
		// Never invoke the real clipboard even if something unexpected triggers a capture in the path scenario.
		writeFileSync(join(bin, "wl-paste"), route === "path" ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh
case "$*" in
  --list-types) printf 'image/png\\n' ;;
  '--no-newline --type image/png') exec cat "$IMAGE_PASTE_TEST_PNG" ;;
  *) exit 1 ;;
esac\n`, { mode: 0o700 });
		tmux("new-session", "-d", "-s", "test", "-x", "120", "-y", "30", "-c", cwd,
			"pi", "--tui-mode", "regular", "--model", model, "--thinking", "off", "--no-approve", "--no-tools",
			"--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-themes",
			"-e", join(root, "extensions/cliproxyapi.ts"), "-e", join(root, "extensions/image-paste.ts"));
		tmux("set-option", "-g", "set-clipboard", "off");
		const pane = () => tmux("capture-pane", "-p", "-t", "test:0.0");
		await until(() => pane().includes(model.split("/")[1]), "pi prompt readiness", 20_000);
		// tmux buffers are nonempty; deliver the empty bracketed frame byte for byte.
		const emptyPaste = ["send-keys", "-t", "test:0.0", "-H", ...Buffer.from("\x1b[200~\x1b[201~").toString("hex").match(/../g)];
		if (route !== "clipboard") {
			const buffer = join(sandbox, "paste.txt");
			writeFileSync(buffer, `"${redPath}"`);
			tmux("load-buffer", "-b", "image-path", buffer);
			const pathPaste = ["paste-buffer", "-p", "-d", "-b", "image-path", "-t", "test:0.0"];
			tmux(...pathPaste, ...(route === "ordered" ? [";", ...emptyPaste] : []));
		} else tmux(...emptyPaste);
		await until(() => pane().includes(markers), "marker insertion", 5_000);
		tmux("send-keys", "-t", "test:0.0", "Home");
		tmux("send-keys", "-t", "test:0.0", "-l", question);
		tmux("send-keys", "-t", "test:0.0", "Enter");
		const { users, assistants } = await until(() => readTurn(agent), "persisted model turn", 45_000);
		check(users.length === 1 && Array.isArray(users[0].content), "expected one user message with content blocks");
		const text = users[0].content.filter(block => block.type === "text").map(block => block.text).join("");
		const images = users[0].content.filter(block => block.type === "image");
		check(text === question + markers, "sent text did not retain the ordered markers");
		check(images.length === colours.length && images.every((image, index) =>
			image.mimeType === "image/png" && image.data === (colours[index] === "red" ? red : blue).toString("base64")),
			"session did not persist the expected PNG bytes in marker order");
		check(assistants.length === 1 && assistants[0].stopReason === "stop", "model did not complete normally");
		const reply = assistants[0].content.filter(block => block.type === "text").map(block => block.text).join(" ");
		check(new RegExp(colours.map(colour => `\\b${colour}\\b`).join("[\\s\\S]*"), "i").test(reply), "model did not identify the fixture colours in order");
		console.log(`PASS ${route}: ordered markers, persisted PNGs and model colours (${((performance.now() - start) / 1_000).toFixed(1)} s)`);
	} finally {
		try { tmux("kill-server"); } catch {}
		rmSync(sandbox, { recursive: true, force: true });
	}
}

const start = performance.now();
try {
	for (const route of ["path", "clipboard", "ordered"]) await scenario(route);
	console.log(`3 image-paste end-to-end scenarios passed (${((performance.now() - start) / 1_000).toFixed(1)} s total).`);
} catch (error) {
	// Don't echo terminal panes, provider errors, session payloads or credentials.
	console.error(`image-paste e2e failed: ${error instanceof ScenarioError ? error.message : "sandbox or tmux error"}`);
	process.exitCode = 1;
}
