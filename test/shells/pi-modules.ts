// Resolve pi's own packages (peer dependencies) from the managed install, as pi does for extensions.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const install = process.env.PI_MANAGED_INSTALL_ROOT ?? join(homedir(), ".pi", "agent", "install");
const scope = join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules", "@earendil-works");
function entry(name: string) {
	const dir = join(scope, name),
		exports = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).exports?.["."];
	// An absolute path, not a URL: require.resolve (overlay.test.ts) goes through this hook too.
	return join(dir, typeof exports === "string" ? exports : exports?.import ?? "dist/index.js");
}
const entries: Record<string, string> = {
	"@earendil-works/pi-coding-agent": entry("pi-coding-agent"),
	"@earendil-works/pi-tui": entry("pi-tui"),
};
registerHooks({ resolve: (specifier, context, next) => next(entries[specifier] ?? specifier, context) });
export const piCodingAgent = pathToFileURL(entries["@earendil-works/pi-coding-agent"]).href;
