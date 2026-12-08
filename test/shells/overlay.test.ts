import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startInfo, finish, type JobInfo } from "../../lib/shells/jobs.ts";

// Measure with pi's own pi-tui (a peer dependency), including on a managed install with no repo-local node_modules.
const require = createRequire(import.meta.url);
function resolvePiTui(): string {
	const pkg = "@earendil-works/pi-tui";
	try {
		return require.resolve(pkg, { paths: [process.env.PI_PACKAGE_DIR ?? import.meta.dirname, import.meta.dirname] });
	} catch {
		const install = process.env.PI_MANAGED_INSTALL_ROOT ?? join(homedir(), ".pi", "agent", "install");
		const version = readFileSync(join(install, "current-version"), "utf8").trim();
		return require.resolve(pkg, { paths: [join(install, "releases", version)] });
	}
}
const piTui = pathToFileURL(resolvePiTui()).href;
registerHooks({
	resolve: (specifier, context, next) => next(specifier === "@earendil-works/pi-tui" ? piTui : specifier, context),
});
const { visibleWidth } = await import(piTui);
const { shellsPanel } = await import("../../lib/shells/overlay.ts");

// ANSI-colouring theme: widths must not count escape codes.
const theme = {
	fg: (color: string, s: string) => `\x1b[3${color.length % 8}m${s}\x1b[39m`,
	bg: (_color: string, s: string) => `\x1b[44m${s}\x1b[49m`,
};
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const job = (id: string, name: string, lastLine = "") => Object.assign(startInfo(id, { command: "sleep 60", name }, Date.now() - 3000), { lastLine });

const panels: { dispose(): void }[] = [];
after(() => panels.forEach((p) => p.dispose()));
function open(jobs: JobInfo[], { rows = 36, text = "", stop = async () => ({ state: "killed" as const }) } = {}) {
	const view = { list: () => jobs, read: () => ({ text }), stop, subscribe: () => () => {} } as any;
	let closed = false;
	const panel = shellsPanel(view, { terminal: { rows }, requestRender() {} }, theme as any, () => (closed = true));
	panels.push(panel);
	panel.render(80); // keys act on what was last drawn, as in pi
	return { panel, closed: () => closed };
}
function box(lines: string[], width: number, rows: number) {
	assert.ok(lines.length <= rows, `${lines.length} lines fit ${rows} rows`);
	for (const line of lines) assert.equal(visibleWidth(line), width, JSON.stringify(strip(line)));
	const plain = lines.map(strip);
	assert.match(plain[0], /^╭─+╮$/);
	assert.match(plain[2], /^├─+┤$/);
	assert.match(plain.at(-3)!, /^├─+┤$/);
	assert.match(plain.at(-1)!, /^╰─+╯$/);
	for (const line of [plain[1], ...plain.slice(3, -3), plain.at(-2)!]) assert.match(line, /^│ .* │$/u);
	return plain;
}
const widths = [12, 40, 81, 120];

test("shellsPanel list: bordered box, exact widths, selected highlight, wide name and long output cut with …", () => {
	const jobs = [
		job("s1", "名前-wide 🎉 job", "日本語の出力 🎉 " + "wide ".repeat(40)),
		job("s2", "long", "x".repeat(300)),
		job("s3", "done"),
	];
	finish(jobs[2], "exited", 0, Date.now());
	for (const width of widths) {
		const { panel } = open(jobs);
		const lines = panel.render(width),
			plain = box(lines, width, 36);
		assert.equal(lines.length, 15 + 6, "fixed body height");
		assert.match(plain[1], /Shells/);
		assert.match(plain[3], /^│ › s1/);
		assert.ok(lines[3].includes("\x1b[44m"), "selected row highlighted");
		assert.ok(!lines[4].includes("\x1b[44m"));
		assert.match(plain.at(-2)!, /↑↓ move|…/);
		if (width === 120) {
			assert.match(plain[3], /名前-wide 🎉 job · running · \ds · command output: 日本語の出力 🎉 wide.*… │$/u);
			assert.match(plain[4], /x… │$/);
			assert.match(plain.at(-2)!, /↑↓ move · Enter output · x stop · Esc close/);
		}
		panel.handleInput("\x1b[B");
		const moved = panel.render(width);
		assert.ok(moved[4].includes("\x1b[44m") && !moved[3].includes("\x1b[44m"), "highlight follows ↓");
	}
});

test("shellsPanel empty, confirm, error and output states keep the whole box", async () => {
	for (const width of widths) {
		const empty = open([]).panel.render(width);
		assert.match(box(empty, width, 36)[3], /^│ No (shells\.|shel…)/);
		assert.ok(!empty.some((l) => l.includes("\x1b[44m")), "nothing highlighted when empty");
	}
	let reject!: (e: Error) => void;
	const { panel } = open([job("s1", "demo")], { stop: () => new Promise((_, r) => (reject = r)) });
	panel.handleInput("x");
	assert.match(box(panel.render(60), 60, 36).at(-2)!, /Stop s1\? y\/n/);
	panel.handleInput("y");
	reject(new Error("stop failed\nsecond line"));
	await new Promise((r) => setImmediate(r));
	for (const width of widths) assert.match(box(panel.render(width), width, 36).at(-2)!, /^│ Error: (stop failed second line|…)/);

	const out = open([job("s7", "名前-wide 🎉")], { rows: 12, text: Array.from({ length: 30 }, (_, i) => `line ${i}\t日本語 ` + "y".repeat(i * 5)).join("\n") });
	out.panel.handleInput("\r");
	for (const width of widths) {
		const lines = out.panel.render(width),
			plain = box(lines, width, 12);
		assert.equal(lines.length, 4 + 6, "12 rows: four body rows");
		if (width >= 40) assert.match(plain[1], /Shell output · s7 名前/u);
		if (width === 120) {
			assert.match(plain[3], /^│ line 26    日本語 y+… │$/u, "tail of the output, tabs expanded, cut with …");
			assert.match(plain[6], /^│ line 29 /);
			assert.match(plain.at(-2)!, /Esc back/);
		}
	}
	out.panel.handleInput("\x1b");
	assert.match(box(out.panel.render(40), 40, 12)[1], /Shells/);
	assert.equal(out.closed(), false);
	out.panel.handleInput("\x1b");
	assert.equal(out.closed(), true);
});

test("shellsPanel: a 40x12 terminal and very short terminals still draw a whole box", () => {
	const jobs = Array.from({ length: 9 }, (_, i) => job(`s${i + 1}`, `job${i + 1}`));
	const { panel } = open(jobs, { rows: 12 });
	for (let i = 0; i < 8; i++) panel.handleInput("\x1b[B");
	const plain = box(panel.render(36), 36, 12);
	assert.match(plain[6], /^│ › s9 job9/, "selection scrolled into the four-row body");
	assert.equal(box(open(jobs, { rows: 5 }).panel.render(20), 20, 7).length, 7, "one body row at minimum");
	for (const width of [0, 1, 3, 4, 5]) for (const line of open(jobs).panel.render(width)) assert.equal(visibleWidth(line), width);
});
