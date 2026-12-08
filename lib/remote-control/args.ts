// `/rc` argument parsing and completion. No pi imports.

export type RcArgs =
	| { cmd: "default" }
	| { cmd: "on" }
	| { cmd: "off" }
	| { cmd: "status" }
	| { cmd: "unpair" }
	| { cmd: "settings" }
	| { cmd: "take"; prefix?: string }
	| { cmd: "pair"; url?: string; code: string }
	| { cmd: "auto"; value?: boolean }
	| { cmd: "error"; message: string };

export const RC_SUBCOMMANDS = [
	{ value: "on", description: "Attach this session to the hub" },
	{ value: "off", description: "Detach this session" },
	{ value: "status", description: "Connection, hub, device and session details" },
	{ value: "pair", description: "Pair this device: /rc pair [url] <code>" },
	{ value: "unpair", description: "Forget this device's hub credentials" },
	{ value: "auto", description: "Show or set auto-enable for new sessions: /rc auto [on|off]" },
	{ value: "settings", description: "Remote control settings panel" },
	{ value: "take", description: "Bring a pi-rc session into this terminal: /rc take [id-prefix]" },
];

export const RC_USAGE = "Usage: /rc [on|off|status|pair [url] <code>|unpair|auto [on|off]|settings|take [id-prefix]]";

const looksLikeUrl = (t: string) => t.includes("://") || /^[^\s/]+:\d+(\/|$)/.test(t);

export function parseRcArgs(raw: string): RcArgs {
	const [sub, ...rest] = String(raw ?? "").trim().split(/\s+/).filter(Boolean);
	if (!sub) return { cmd: "default" };
	switch (sub.toLowerCase()) {
		case "on":
		case "off":
		case "status":
		case "unpair":
		case "settings":
			if (rest.length) return { cmd: "error", message: `/rc ${sub} takes no arguments` };
			return { cmd: sub.toLowerCase() as "on" | "off" | "status" | "unpair" | "settings" };
		case "pair": {
			if (!rest.length) return { cmd: "error", message: "Usage: /rc pair <url> <code> (omit the URL only if already saved)" };
			if (looksLikeUrl(rest[0])) {
				const code = rest.slice(1).join("");
				if (!code) return { cmd: "error", message: "Usage: /rc pair [url] <code>" };
				return { cmd: "pair", url: rest[0], code };
			}
			return { cmd: "pair", code: rest.join("") };
		}
		case "take":
			if (!rest.length) return { cmd: "take" };
			if (rest.length === 1 && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rest[0])) return { cmd: "take", prefix: rest[0] };
			return { cmd: "error", message: "Usage: /rc take [id-prefix]" };
		case "auto": {
			if (!rest.length) return { cmd: "auto" };
			const v = rest.join(" ").toLowerCase();
			if (rest.length === 1 && (v === "on" || v === "off")) return { cmd: "auto", value: v === "on" };
			return { cmd: "error", message: "Usage: /rc auto [on|off]" };
		}
		default:
			return { cmd: "error", message: `Unknown subcommand "${sub}". ${RC_USAGE}` };
	}
}

export type Completion = { value: string; label: string; description?: string };

/** `prefix` is the whole argument text typed so far; values replace it. */
export function rcCompletions(prefix: string): Completion[] | null {
	const p = String(prefix ?? "").replace(/^\s+/, "");
	let items: Completion[];
	if (/^auto\s/i.test(p)) {
		const arg = p.replace(/^auto\s+/i, "").toLowerCase();
		items = ["on", "off"].filter((v) => v.startsWith(arg)).map((v) => ({ value: `auto ${v}`, label: v }));
	} else if (/\s/.test(p)) {
		return null;
	} else {
		items = RC_SUBCOMMANDS.filter((s) => s.value.startsWith(p.toLowerCase())).map((s) => ({ value: s.value, label: s.value, description: s.description }));
	}
	return items.length ? items : null;
}
