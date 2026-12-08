import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_PASTE_PATHS = 8;
const MAX_PATH_PASTE_LENGTH = 32_768;
const imageExtension = /\.(?:png|jpe?g|gif|webp|bmp)$/i;
const control = /[\x00-\x1f\x7f-\x9f]/;
const networkPath = /^[\\/]{2}/;
const drivePath = /^[a-z]:[\\/]/i;

export interface PathContext {
	cwd: string;
	home: string;
	windows: boolean;
}

export function hasImageExtension(path: string): boolean {
	return imageExtension.test(path);
}

function safeLocalName(path: string, windows: boolean): boolean {
	if (!path || networkPath.test(path) || control.test(path) || /[$*?\[\]{}]/.test(path)) return false;
	if (!windows) return !/[:\\]/.test(path);
	const tail = drivePath.test(path) ? path.slice(2) : path;
	return !/[<>:"|]/.test(tail) && !/%[^%]+%/.test(tail) &&
		!tail.split(/[\\/]/).some(part => (part !== "." && part !== ".." && /[. ]$/.test(part)) ||
			/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part));
}

/** Normalize an unquoted name from the lexer or a clipboard file list, without touching the filesystem. */
export function localPath(name: string, { cwd, home, windows }: PathContext): string | undefined {
	if (name.length > MAX_PATH_PASTE_LENGTH) return;
	const rules = windows ? win32 : posix;
	if (/^file:/i.test(name)) {
		// Check the original authority and separators before URL normalization.
		if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(name) || /[\x00-\x20\x7f-\x9f\\?#]/.test(name)) return;
		try { name = fileURLToPath(name, { windows }); } catch { return; }
	}
	if (!safeLocalName(name, windows)) return;
	if (name.startsWith("~/") || (windows && name.startsWith("~\\"))) {
		if (!rules.isAbsolute(home) || !safeLocalName(home, windows)) return;
		name = rules.join(home, name.slice(2));
	}
	if (!rules.isAbsolute(name) || (windows && !drivePath.test(name))) {
		if (!rules.isAbsolute(cwd) || !safeLocalName(cwd, windows) || (windows && !drivePath.test(cwd))) return;
	}
	const resolved = rules.resolve(cwd, name);
	return safeLocalName(resolved, windows) && (!windows || drivePath.test(resolved)) ? resolved : undefined;
}

function splitPathLine(line: string, windows: boolean): string[] | undefined {
	// Explorer's CF_HDROP fallback can supply one *unquoted* absolute path with spaces.
	if (windows && drivePath.test(line) && !line.includes('"') && hasImageExtension(line) &&
		!line.split(/ +/).slice(0, -1).some(part => hasImageExtension(part) || /^[a-z]:[\\/]$/i.test(part)) &&
		!/[ ](?:[a-z]:[\\/]|[\\/]{2}|file:)/i.test(line)) return [line];

	const names: string[] = [];
	let name = "", quote = "", active = false, quotedOrEscaped = false;
	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (char === "\\" && !windows && quote !== "'") {
			const next = line[i + 1];
			// Reject UNC before unescaping; a literal backslash is not a portable paste path.
			if (!next || next === "\\" || /[\p{L}\p{N}]/u.test(next)) return;
			name += next;
			active = quotedOrEscaped = true;
			i++;
		} else if (quote) {
			if (char === quote) quote = "";
			else name += char;
		} else if (char === "'" || char === '"') {
			quote = char;
			active = quotedOrEscaped = true;
		} else if (char === " ") {
			if (active) names.push(name);
			if (names.length > MAX_PASTE_PATHS) return;
			name = "";
			active = false;
		} else {
			name += char;
			active = true;
		}
	}
	if (quote) return;
	if (active) names.push(name);
	if (names.length <= 1 || quotedOrEscaped) return names;
}

function trimLineSpaces(line: string): string {
	let first = 0, end = line.length;
	while (line[first] === " ") first++;
	while (end > first && line[end - 1] === " ") end--;
	return line.slice(first, end);
}

/** A whole, bounded paste must look like image paths without consulting the filesystem. */
export function parseImagePaths(text: string, context: PathContext): string[] | undefined {
	if (text.length > MAX_PATH_PASTE_LENGTH) return;
	let end = text.length;
	while (end > 0 && " '\"\r\n".includes(text[end - 1])) end--;
	if (!hasImageExtension(text.slice(0, end))) return;
	const paths: string[] = [];
	for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
		if (control.test(raw)) return;
		const names = splitPathLine(trimLineSpaces(raw), context.windows);
		if (!names) return;
		for (const name of names) {
			if (!hasImageExtension(name) || paths.length === MAX_PASTE_PATHS) return;
			const path = localPath(name, context);
			if (!path || !hasImageExtension(path)) return;
			paths.push(path);
		}
	}
	if (paths.length) return paths;
}
