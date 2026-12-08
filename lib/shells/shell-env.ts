import { delimiter, join } from "node:path";

/** Mirrors pi's local bash getShellEnv + resolveSpawnContext (not arbitrary bash replacements). */
export function shellEnv(
	base: NodeJS.ProcessEnv,
	agentDir: string,
	session: { id: string; file?: string; provider?: string; model?: string; thinking?: string },
) {
	const env = { ...base };
	const path = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
	const bin = join(agentDir, "bin");
	if (!(env[path] ?? "").split(delimiter).includes(bin)) env[path] = [bin, env[path]].filter(Boolean).join(delimiter);
	for (const [key, value] of Object.entries({
		PI_SESSION_ID: session.id,
		PI_SESSION_FILE: session.file,
		PI_PROVIDER: session.provider,
		PI_MODEL: session.model,
		PI_REASONING_LEVEL: session.thinking,
	})) {
		if (value) env[key] = value;
		else delete env[key];
	}
	return env;
}
