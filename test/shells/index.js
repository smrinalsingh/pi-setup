import { readdirSync } from "node:fs";
for (const file of readdirSync(import.meta.dirname)
	.filter((f) => f.endsWith(".test.ts"))
	.sort())
	await import(`./${file}`);
