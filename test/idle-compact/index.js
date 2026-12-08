// `node --test test/idle-compact/` runs every *.test.ts here. The preflight uses pi's own compaction
// helpers at run time, so pi's packages are resolved from the managed install, as test/shells does.
import { readdirSync } from "node:fs";
import "../shells/pi-modules.ts";

for (const file of readdirSync(import.meta.dirname).filter(file => file.endsWith(".test.ts")).sort()) await import(`./${file}`);
