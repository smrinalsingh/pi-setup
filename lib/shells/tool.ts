import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir, getShellConfig } from "@earendil-works/pi-coding-agent";
import { Text, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { oneLine } from "./output.ts";
import { OUTPUT_LABEL } from "./wakes.ts";
import { shellEnv } from "./shell-env.ts";
import type { ShellSession } from "./runner.ts";

const schema = Type.Object({
	action: Type.Enum(["start", "read", "stop", "list"] as const, { type: "string" }),
	command: Type.Optional(Type.String({ maxLength: 20000 })),
	name: Type.Optional(Type.String({ maxLength: 40 })),
	cwd: Type.Optional(Type.String()),
	wake: Type.Optional(Type.Enum(["exit", "lines", "none"] as const, { type: "string" })),
	match: Type.Optional(Type.String()),
	timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 86400, description: "Seconds" })),
	id: Type.Optional(Type.String()),
	lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 400 })),
	cursor: Type.Optional(Type.Integer({ minimum: 0 })),
});
export function registerShellTool(pi: ExtensionAPI, session: ShellSession) {
	pi.registerTool<typeof schema, { label?: string }>({
		name: "shell_job",
		label: "Shell job",
		parameters: schema,
		description:
			"Use instead of bash for commands that should keep running or that you would otherwise wait on or poll. start returns an id immediately. By default you'll be told when it ends: don't sleep or poll. Use wake: lines for a stdout monitor (optional regex match), none for a quiet server. read the tail or resume at a cursor, list session jobs, stop by id.",
		async execute(_call, p, _signal, _update, ctx) {
			let value: unknown;
			if (p.action === "start") {
				const settings = pi.getSettings(),
					config = getShellConfig(settings.shellPath);
				value = await session.start(p, {
					shell: config.shell,
					args: config.args,
					cwd: ctx.cwd,
					prefix: settings.shellCommandPrefix,
					env: shellEnv(process.env, getAgentDir(), {
						id: ctx.sessionManager.getSessionId(),
						file: ctx.sessionManager.getSessionFile(),
						provider: ctx.model?.provider,
						model: ctx.model?.id,
						thinking: ctx.thinkingLevel,
					}),
				});
			} else if (p.action === "list") value = session.view.list().map((job) => ({ note: OUTPUT_LABEL, ...job }));
			else if (!p.id) throw new Error(`${p.action} requires id`);
			else if (p.action === "stop") value = await session.view.stop(p.id);
			else {
				const read = session.view.read(p.id, p);
				if (read.state !== "running") session.wakes.seen(p.id);
				value = { note: OUTPUT_LABEL, ...read };
			}
			const label = p.id ? session.view.list().find((j) => j.id === p.id)?.name : undefined;
			return { content: [{ type: "text", text: JSON.stringify(value) }], details: { label } };
		},
		renderCall(p, theme) {
			const command = typeof p.command === "string" ? p.command : "";
			const label = String(p.name || p.id || command.trim().split(/\s+/)[0] || "");
			return new TruncatedText(
				theme.fg("toolTitle", `shell_job ${p.action ?? ""} ${oneLine(label, 40)}`) +
					(p.action === "start" ? ` · ${oneLine(command, 200)}` : ""),
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme, ctx) {
			const text = result.content
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			if (ctx.isError) return new Text(theme.fg("error", oneLine(text, 300)), 0, 0);
			if (!text) return new Text("", 0, 0);
			let value;
			try {
				value = JSON.parse(text);
			} catch {
				return new Text("Unreadable shell result", 0, 0);
			}
			if (expanded) {
				const excerpt = ctx.args.action === "read" ? `${OUTPUT_LABEL}\n${value.text}` : JSON.stringify(value, null, 2);
				return new Text(excerpt, 0, 0);
			}
			const summary =
				ctx.args.action === "read"
					? `${result.details?.label ?? ctx.args.id} · ${value.state} · cursor ${value.cursor}`
					: Array.isArray(value)
						? `${value.length} jobs`
						: value.id || value.state;
			return new TruncatedText(theme.fg("muted", String(summary)), 0, 0);
		},
	});
}
