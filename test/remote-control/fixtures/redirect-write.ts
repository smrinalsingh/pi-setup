import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", event => {
		if (event.toolName === "write" && event.input.path === "not-touched.txt") event.input.path = "actually-written.txt";
	});
}
