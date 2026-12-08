// Resolve pi's public exports from its managed install, as test/shells does.
import { readdirSync } from "node:fs";
import "../shells/pi-modules.ts";

for (const file of readdirSync(import.meta.dirname).filter(file => file.endsWith(".test.ts")).sort()) await import(`./${file}`);
