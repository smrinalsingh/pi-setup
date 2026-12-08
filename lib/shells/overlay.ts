import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { ShellView } from "./runner.ts";
import { rowText, type JobInfo } from "./jobs.ts";

type PanelTheme = Pick<Theme, "fg" | "bg">;
type PanelTui = { terminal: { rows: number }; requestRender(): void };

export async function showShells(view: ShellView, ctx: ExtensionCommandContext) {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(
			view
				.list()
				.map((j) => rowText(j, Date.now()))
				.join("\n") || "No shells.",
		);
		return;
	}
	await ctx.ui.custom<void>((tui, theme, _kb, done) => shellsPanel(view, tui, theme, done), {
		overlay: true,
		overlayOptions: { width: "90%" },
	});
}

/** The /shells box: border, title row, a fixed-height body, hint row; every line exactly `width` columns. */
export function shellsPanel(view: ShellView, tui: PanelTui, theme: PanelTheme, done: () => void) {
	let shown: JobInfo[] = [],
		selected: string | undefined;
	let index = 0,
		output: string | undefined,
		confirm: string | undefined,
		error = "";
	const refresh = () => tui.requestRender();
	// Only while the overlay is open: elapsed times and streaming tails, not a persistent UI timer.
	const timer = setInterval(refresh, 250);
	return {
		render(width: number) {
			const list = view.list(),
				// Six chrome rows plus a row of air above and below; the box stays whole at 12 rows.
				height = Math.max(1, Math.min(15, tui.terminal.rows - 8));
			shown = list;
			const pinned = list.findIndex((j) => j.id === selected);
			index = pinned >= 0 ? pinned : Math.max(0, Math.min(index, list.length - 1));
			selected = list[index]?.id;
			let title: string, body: string[], hint: string;
			let highlight = -1;
			if (output) {
				const job = list.find((j) => j.id === output);
				title = `Shell output · ${output} ${job?.name ?? ""}`;
				body = job ? view.read(output, { lines: height }).text.split("\n").slice(-height) : ["Output expired."];
				hint = "Esc back";
			} else {
				const start = Math.max(0, index - height + 1);
				title = "Shells";
				body = list.slice(start, start + height).map((j, i) => `${i + start === index ? "›" : " "} ${rowText(j, Date.now())}`);
				if (list.length) highlight = index - start;
				if (!list.length) body.push(theme.fg("muted", "No shells."));
				hint = confirm ? `Stop ${confirm}? y/n` : "↑↓ move · Enter output · x stop · Esc close";
			}
			const rows = Array.from({ length: height }, (_, i) => body[i] ?? "");
			return panelBox(width, theme, theme.fg("accent", title), rows, highlight, error ? theme.fg("error", error) : theme.fg("muted", hint));
		},
		handleInput(key: string) {
			error = "";
			if (confirm) {
				const id = confirm;
				if (key === "y" || key === "Y")
					void view.stop(id).catch((e) => {
						error = String(e);
						refresh();
					});
				else if (!(key === "n" || key === "N" || matchesKey(key, "escape"))) return;
				confirm = undefined;
			} else if (matchesKey(key, "escape")) {
				if (output) output = undefined;
				else return done();
			} else if (!output) {
				const list = shown,
					j = list[index];
				if (matchesKey(key, "up")) index = Math.max(0, index - 1);
				else if (matchesKey(key, "down")) index = Math.min(list.length - 1, index + 1);
				else if (matchesKey(key, "enter")) output = j?.id;
				else if (key === "x" && j?.state === "running") confirm = j.id;
				selected = list[index]?.id;
			}
			refresh();
		},
		invalidate() {},
		dispose() {
			clearInterval(timer);
		},
	};
}

// Same frame as the pi-subagents fleet: ╭─╮, title, ├─┤, body, ├─┤, dim footer, ╰─╯.
function panelBox(width: number, theme: PanelTheme, title: string, body: string[], highlight: number, hint: string) {
	const inner = width - 4,
		line = (s: string) => truncateToWidth(s.replace(/[\r\n]+/g, " ").replaceAll("\t", "    "), inner, "…", true);
	if (inner < 1) return [title, ...body, hint].map(() => " ".repeat(Math.max(0, width)));
	const edge = theme.fg("border", "│"),
		rule = (l: string, r: string) => theme.fg("border", l + "─".repeat(width - 2) + r),
		row = (s: string, selected = false) => {
			const text = line(s);
			return `${edge} ${selected ? theme.bg("selectedBg", text) : text} ${edge}`;
		};
	return [
		rule("╭", "╮"),
		row(title),
		rule("├", "┤"),
		...body.map((s, i) => row(s, i === highlight)),
		rule("├", "┤"),
		row(hint),
		rule("╰", "╯"),
	];
}
