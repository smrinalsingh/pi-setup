// Terminal presence (DESIGN.md §12.6). Pi gives the listener a terminal sequence, not a key event.
export function supportsTerminalPresence(mode: string, features: unknown): boolean {
	return mode === "tui" && Array.isArray(features) && features.includes("presence");
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

// Only keyboard encodings, not arbitrary CSI/OSC replies. In particular CSI row;col R is a cursor report,
// not F3. In the Kitty encodings event 1 is press, 2 repeat, 3 release (not counted).
const SS3_KEY = /^\x1bO[ABCDHFMPQRS]$/;
const CSI_KEY = /^\x1b\[(?:Z|(?:1;[1-9]\d{0,2}(?::[12])?)?[ABCDHFPQS])$/;
const TILDE_KEY = /^\x1b\[(?:[1-8]|1[1-5789]|2[0134])(?:;[1-9]\d{0,2}(?::[12])?)?~$/;
const KITTY_KEY = /^\x1b\[(\d{1,7})(?::\d{0,7})?(?::\d{1,7})?(?:;[1-9]\d{0,2}(?::[12])?)?u$/;
const MODIFY_OTHER_KEY = /^\x1b\[27;[1-9]\d?;(\d{1,7})~$/;
const META_KEY = /^\x1b[\x01-\x1a a-z0-9BF\x7f]$/;

export function isTerminalPresenceInput(data: string): boolean {
	// A raw Escape can be the flushed start of a terminal report, not a key press.
	if (data === "\x1b") return false;
	if (data.length === 1) return data.charCodeAt(0) < 0x80 || data.charCodeAt(0) >= 0xa0;
	if (data.length === 2 && data.codePointAt(0)! > 0xffff) return true;
	if (data.startsWith(PASTE_START)) return data.endsWith(PASTE_END) && data.length > PASTE_START.length + PASTE_END.length;
	if (META_KEY.test(data) || SS3_KEY.test(data) || CSI_KEY.test(data) || TILDE_KEY.test(data)) return true;
	const key = KITTY_KEY.exec(data) ?? MODIFY_OTHER_KEY.exec(data);
	if (key) {
		const code = Number(key[1]);
		return code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
	}
	// Fullscreen pi consumes mouse events before this hook; a delivered mouse packet is not proof of input.
	return false;
}

// pi-tui 1.7 defaults: 10 ms for Escape (100 ms over SSH), 50 ms for partial sequences.
// Allow 150 ms from the flush: the buffer now delivers the tail as if it were plain typing.
const CONTINUATION_WINDOW_MS = 150;
// For an unrecognised control string, StdinBuffer re-emits just the introducer and reparses the rest.
const FLUSHED_INTRODUCERS = new Set(["\x1b", "\x1bO", "\x1b]", "\x1bP", "\x1b_"]);
const PARTIAL_CSI = /^\x1b\[[\x20-\x3f]*$/; // parameter/intermediate bytes, no final byte
function isPossibleEscapePrefix(data: string): boolean {
	if (FLUSHED_INTRODUCERS.has(data) || PARTIAL_CSI.test(data)) return true;
	return data.startsWith("\x1b[M") && data.length < 6; // legacy mouse needs three coordinate/button bytes
}

/** Leading edge only: no timer, queued input, or trailing signal after the user stops typing. */
export function createSeenGate(now: () => number) {
	let lastSeen = -Infinity;
	let ignoreUntil = -Infinity;
	return (data: string, connected: boolean): boolean => {
		if (isPossibleEscapePrefix(data)) {
			ignoreUntil = now() + CONTINUATION_WINDOW_MS;
			return false;
		}
		if (!connected || !isTerminalPresenceInput(data)) return false;
		const at = now();
		if (at < ignoreUntil || at - lastSeen < 20_000) return false;
		lastSeen = at;
		return true;
	};
}
