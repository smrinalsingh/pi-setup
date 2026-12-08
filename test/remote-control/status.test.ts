import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AttachInput,
	cleanHubText,
	decideAttach,
	footerText,
	formatDuration,
	formatStatus,
	latestRcChoice,
	oneLineStatus,
	sessionTitle,
	type StatusInfo,
} from "../../lib/remote-control/status.ts";

const base: AttachInput = { env: undefined, subagentChild: false, paired: true, mode: "tui", sessionChoice: undefined, flag: false, autoEnable: false };
const on = (over: Partial<AttachInput>) => decideAttach({ ...base, ...over });

test("attach rules, first match wins (§8.3)", () => {
	// 1. PI_RC=0 beats everything
	assert.equal(on({ env: "0", flag: true, autoEnable: true, sessionChoice: true }), false);
	assert.equal(on({ env: "0", subagentChild: true, sessionChoice: true, mode: "rpc" }), false);
	// 2. a pi-subagents child never attaches, even with an inherited rc entry, --rc or PI_RC=1
	assert.equal(on({ subagentChild: true, sessionChoice: true, mode: "rpc" }), false);
	assert.equal(on({ subagentChild: true, flag: true, env: "1", autoEnable: true, sessionChoice: true }), false);
	assert.equal(on({ subagentChild: true, autoEnable: true }), false);
	assert.equal(on({ subagentChild: false, sessionChoice: true, mode: "rpc" }), true, "the same session attaches outside a child");
	// 3. not paired
	assert.equal(on({ paired: false, flag: true, env: "1", sessionChoice: true }), false);
	// 4. only tui and rpc
	for (const mode of ["print", "json"]) {
		assert.equal(on({ mode, flag: true, env: "1", autoEnable: true, sessionChoice: true }), false, mode);
	}
	// 5. the session's own choice beats flag, env and auto
	assert.equal(on({ sessionChoice: false, flag: true, env: "1", autoEnable: true }), false);
	assert.equal(on({ sessionChoice: true, mode: "rpc" }), true);
	// 6. --rc or PI_RC=1
	assert.equal(on({ flag: true, mode: "rpc" }), true);
	assert.equal(on({ env: "1", mode: "rpc" }), true);
	// 7. autoEnable only in tui
	assert.equal(on({ autoEnable: true }), true);
	assert.equal(on({ autoEnable: true, mode: "rpc" }), false);
	// 8. otherwise off
	assert.equal(on({}), false);
	assert.equal(on({ env: "yes" }), false);
});

test("decideAttach: takeover overrides a hosted RPC session's saved off choice only", () => {
	assert.equal(on({ mode: "rpc", sessionChoice: false, env: "1", takeover: true }), true);
	assert.equal(on({ mode: "tui", sessionChoice: false, env: "1", takeover: true }), false);
	assert.equal(on({ mode: "rpc", subagentChild: true, env: "1", takeover: true }), false);
	assert.equal(on({ mode: "rpc", paired: false, env: "1", takeover: true }), false);
});

test("latestRcChoice uses the last rc custom entry", () => {
	const rc = (enabled: unknown) => ({ type: "custom", customType: "rc", data: { enabled } });
	assert.equal(latestRcChoice([]), undefined);
	assert.equal(latestRcChoice([rc(true), { type: "custom", customType: "other", data: { enabled: false } }]), true);
	assert.equal(latestRcChoice([rc(true), rc(false)]), false);
	assert.equal(latestRcChoice([rc(false), rc("bad")]), false);
});

test("session title: name, else first user message (≤ 200 chars, one line), else New session", () => {
	assert.equal(sessionTitle("Named", "first"), "Named");
	assert.equal(sessionTitle(null, "  fix\n the   test "), "fix the test");
	assert.equal(sessionTitle(undefined, "y".repeat(300)).length, 200);
	assert.equal(sessionTitle(null, undefined), "New session");
	assert.equal(sessionTitle("", "  "), "New session");
});

test("footer text per connection state", () => {
	assert.equal(footerText("connected", 0), "rc ●");
	assert.equal(footerText("connected", 2), "rc ● 2");
	assert.equal(footerText("connecting", 0), "rc ○");
	assert.equal(footerText("retrying", 3), "rc ○");
	assert.equal(footerText("unauthorized", 0), "rc ✗");
	assert.equal(footerText("revoked", 0), "rc ✗");
	assert.equal(footerText("detached", 0), undefined);
	assert.equal(footerText("replaced", 0), undefined);
});

const info: StatusInfo = {
	paired: true,
	state: "connected",
	hubName: "Home",
	hubUrl: "http://192.0.2.10:8377",
	deviceName: "test-machine",
	deviceId: "d_ab12cd34ef56",
	title: "Fix the flaky test",
	sessionId: "0199",
	viewers: 1,
	autoEnable: false,
	connectedAt: 1000,
	now: 1000 + 5 * 60_000 + 12_000,
};

test("/rc status text has every field and no token", () => {
	assert.equal(
		formatStatus(info),
		[
			"Remote control: connected",
			"Hub: Home (http://192.0.2.10:8377)",
			"Hub transport: plain HTTP (LAN)",
			"Device: test-machine (d_ab12cd34ef56)",
			"Session: Fix the flaky test (0199)",
			"Viewers: 1",
			"Auto-enable on new sessions: off",
			"Last error: none",
			"Connected for: 5m 12s",
		].join("\n"),
	);
	const bad = formatStatus({ ...info, state: "unauthorized", lastError: "hub rejected this device (4401 unauthorized)" });
	assert.match(bad, /^Remote control: unauthorized: pair again with \/rc pair/);
	assert.match(bad, /Last error: hub rejected/);
	assert.match(bad, /Connected for: -/);
	assert.match(bad, /Viewers: 0/);
	assert.match(formatStatus({ ...info, paired: false, state: "detached" }), /^Remote control: not paired/);
	assert.match(formatStatus({ ...info, agents: "Agents: 2 running, 1 needs attention" }), /\nViewers: 1\nAgents: 2 running, 1 needs attention\nAuto-enable/);
	assert.equal(oneLineStatus(info), "rc: connected to Home, 1 viewer");
	assert.equal(oneLineStatus({ ...info, viewers: 2 }), "rc: connected to Home, 2 viewers");
	assert.equal(oneLineStatus({ ...info, state: "retrying", lastError: "x" }), "rc: reconnecting (last error: x)");
});

test("/rc status reports pinned TLS without printing the full pin", () => {
	const hubUrl = "https://hub.example:8378";
	const hubPin = `sha256/${"A".repeat(43)}`;
	const status = formatStatus({ ...info, hubUrl, hubPin });
	assert.match(status, /^Hub transport: TLS, pinned sha256\/AAAAAAAA…$/m);
	assert.ok(!status.includes(hubPin));
	assert.match(formatStatus({ ...info, hubUrl }), /invalid hub pairing/);
});

test("formatDuration", () => {
	assert.equal(formatDuration(0), "0s");
	assert.equal(formatDuration(59_999), "59s");
	assert.equal(formatDuration(61_000), "1m 1s");
	assert.equal(formatDuration(3_600_000 + 120_000), "1h 2m");
});

test("cleanHubText removes control and format characters (escape sequences, bidi overrides) and cuts", () => {
	assert.equal(cleanHubText("Home\x1b[2J\x1b]0;pwned\x07 Hub\r\n\u202eevil\u200b"), "Home[2J]0;pwned Hubevil");
	assert.equal(cleanHubText("\x9b31mx\x7f"), "31mx");
	assert.equal(cleanHubText("ünïcödé ✓ 家"), "ünïcödé ✓ 家");
	assert.equal(cleanHubText("a".repeat(500), 10), "a".repeat(10));
	assert.equal(cleanHubText(42), "");
	assert.equal(cleanHubText(undefined), "");
});

test("/rc status and the one-line status show hub-supplied strings without control characters", () => {
	const evil = {
		...info,
		hubName: "Ho\x1b[31mme\x07",
		deviceName: "dev\x1b]52;c;bad\x07ice",
		title: "t\u202eitle\nnext",
		lastError: "connection closed (1011 \x1b[2Jbye)",
	};
	const out = formatStatus({ ...evil, agents: "Agents: \u001b!\u202e" });
	assert.ok(!/[\x00-\x08\x0b-\x1f\x7f\u202e]/.test(out), JSON.stringify(out));
	assert.equal(out.split("\n").length, 10, "no extra lines from a hub string");
	assert.match(out, /^Hub: Ho\[31mme \(/m);
	assert.match(out, /^Session: titlenext \(/m);
	assert.match(out, /^Last error: connection closed \(1011 \[2Jbye\)$/m);
	assert.equal(oneLineStatus({ ...evil, state: "connected" }), "rc: connected to Ho[31mme, 1 viewer");
	assert.ok(!/\x1b/.test(oneLineStatus({ ...evil, state: "retrying" })));
});
