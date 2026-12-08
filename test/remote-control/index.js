// Lets `node --test test/remote-control/` run every *.test.ts here: Node 24 treats a directory argument
// as a module path, which resolves to this index.js.
import { readdirSync } from "node:fs";

for (const f of readdirSync(import.meta.dirname).filter((f) => f.endsWith(".test.ts")).sort()) await import(`./${f}`);
