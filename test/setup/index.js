import { readdirSync } from "node:fs";

for (const file of readdirSync(import.meta.dirname).filter((file) => file.endsWith(".test.mjs")).sort()) await import(`./${file}`);
