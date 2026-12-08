import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Container, TruncatedText } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { fileResultRow, saveFile, sentFileText, type SentFile } from "./files.ts";

const schema = Type.Object({
	path: Type.String({ minLength: 1, description: "Absolute path or path relative to the session's working directory" }),
	caption: Type.Optional(Type.String({ maxLength: 500 })),
});
export function registerFileTool(pi: ExtensionAPI, paired: () => boolean, filesAttached: () => boolean) {
	pi.registerTool<typeof schema, { file: SentFile }>({
		name: "send_file",
		label: "Send file",
		description: "Send a file the owner should look at on their phone or browser in Pi Remote. Use this for a screenshot, chart, report or log, not to read or move files. Images, PDFs, Markdown (shown formatted) and HTML open in the panel. An HTML file is shown as a still page: put its CSS inline, embed images as data: URLs or inline SVG, and do not rely on scripts, links or outside resources, which do nothing there.",
		exposure: "model-only", // Nested tool executions have no visible transcript block to carry the card.
		parameters: schema,
		async execute(_call, { path, caption }, signal, _update, ctx) {
			if (!paired()) throw new Error("Pi Remote: this device is not paired.");
			const file = await saveFile(getAgentDir(), ctx.cwd, path, caption, signal);
			return { content: [{ type: "text", text: sentFileText(file, filesAttached()) }], details: { file } };
		},
		renderCall() { return new Container(); },
		renderResult(result, _options, theme, ctx) {
			const row = fileResultRow(result, ctx.args?.path, ctx.isError);
			return new TruncatedText(theme.fg(ctx.isError ? "error" : "toolTitle", row), 0, 0);
		},
	});
}
