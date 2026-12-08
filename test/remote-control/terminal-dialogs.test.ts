import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import { DialogTracker } from "../../lib/remote-control/dialogs.ts";
import { wrapTerminalDialogs } from "../../lib/remote-control/terminal-dialogs.ts";
import { WaitingTracker } from "../../lib/remote-control/waiting.ts";

function fixture() {
	const calls: { opts?: ExtensionUIDialogOptions; finish: (result: any) => void }[] = [];
	const events: string[] = [];
	// Each original returns what the terminal picked, or its cancel/default on abort, as in pi.
	const open = <T>(opts: ExtensionUIDialogOptions | undefined, onAbort: T) => new Promise<T>(resolve => {
		events.push("start");
		const abort = () => finish(onAbort);
		const finish = (result: T) => {
			opts?.signal?.removeEventListener("abort", abort);
			events.push("end");
			resolve(result);
		};
		calls.push({ opts, finish });
		if (opts?.signal?.aborted) abort();
		else opts?.signal?.addEventListener("abort", abort, { once: true });
	});
	const ui = {
		select: (_title, _options, opts) => open(opts, undefined),
		confirm: (_title, _message, opts) => open(opts, false),
		input: (_title, _placeholder, opts) => open(opts, undefined),
		editor: () => open(undefined, undefined),
	} satisfies Pick<ExtensionUIContext, "select" | "confirm" | "input" | "editor">;
	const dialogs = new DialogTracker(() => {});
	const prompts = new WaitingTracker();
	const wrap = (version = "1.8.0", warn: () => void = () => assert.fail("wrap failed")) =>
		wrapTerminalDialogs(version, () => ui as unknown as ExtensionUIContext, dialogs, () => prompts.ownPanelOpen, warn);
	return { ui: ui as unknown as ExtensionUIContext, calls, events, dialogs, prompts, wrap };
}

test("terminal wrapper is off without an exact pi 1.8.0 version", () => {
	const { ui, wrap } = fixture();
	const select = ui.select;
	for (const version of ["1.7.0", "1.8.0-beta.1", "1.8.1", "1.9.0"]) assert.equal(wrap(version), undefined);
	assert.equal(ui.select, select);
});

test("a panel answer closes the original dialog by signal before delivering the answer to pi's caller", async () => {
	const { ui, dialogs, events, calls, wrap } = fixture();
	const original = ui.select;
	const unwrap = wrap()!;
	const localSignal = new AbortController();
	const opts = { signal: localSignal.signal, timeout: 250, blockedKind: "question" } as const;
	const result = ui.select("Pick one", ["local", "panel"], opts);
	const dialog = dialogs.state!;
	assert.equal(calls[0].opts?.timeout, 250);
	assert.equal(calls[0].opts?.blockedKind, "question");
	assert.ok(dialog.expiresAt! > Date.now() + 250, "the terminal rounds timeouts up to one-second ticks");
	assert.deepEqual(dialogs.answer({ id: dialog.id, value: "panel" }), {});
	assert.ok(calls[0].opts?.signal?.aborted);
	assert.ok(!localSignal.signal.aborted);
	assert.deepEqual(events, ["start", "end"]);
	assert.equal(await result, "panel");
	assert.throws(() => dialogs.answer({ id: dialog.id, value: "local" }), /gone/);
	unwrap();
	assert.equal(ui.select, original);
});

test("the terminal winning, caller abort, and pre-aborted calls retain their local results", async () => {
	const { ui, calls, dialogs, wrap } = fixture();
	wrap();
	const local = ui.confirm("Keep going?", "Yes or No");
	const first = dialogs.state!.id;
	calls[0].finish(false);
	assert.equal(await local, false);
	assert.throws(() => dialogs.answer({ id: first, confirmed: true }), /gone/);

	const abort = new AbortController();
	const input = ui.input("Type", "text", { signal: abort.signal });
	const second = dialogs.state!.id;
	abort.abort();
	assert.throws(() => dialogs.answer({ id: second, value: "late" }), /gone/);
	assert.equal(await input, undefined);
	assert.equal(await ui.input("Already aborted", undefined, { signal: abort.signal }), undefined);
	assert.equal(dialogs.state, null);
});

test("wrapping an editor advertises read-only and leaves the native editor to close itself", async () => {
	const { ui, calls, dialogs, wrap } = fixture();
	wrap();
	const result = ui.editor("Edit locally", "initial");
	const d = dialogs.state!;
	assert.equal(d.readOnly, true);
	assert.equal(d.method === "editor" && d.prefill, "initial");
	assert.throws(() => dialogs.answer({ id: d.id, value: "remote" }), /bad_request/);
	assert.throws(() => dialogs.answer({ id: d.id, cancelled: true }), /bad_request/);
	assert.equal(calls[0].opts, undefined);
	calls[0].finish("local edits");
	assert.equal(await result, "local edits");
	assert.equal(dialogs.state, null);
});

test("/rc's own dialogs and over-limit terminal dialogs still run locally but are not offered", async () => {
	const { ui, calls, dialogs, wrap } = fixture();
	wrap();
	const own = new WaitingTracker().ownPanel(() => ui.confirm("Unpair?", "Confirm"));
	assert.equal(dialogs.state, null);
	assert.equal(calls[0].opts, undefined);
	calls[0].finish(false);
	assert.equal(await own, false);
	const oversized = ui.select("Too many", Array(101).fill("x"));
	assert.equal(dialogs.state, null);
	calls[1].finish("x");
	assert.equal(await oversized, "x");
});

test("a wrap failure leaves pi untouched, stays off for the process, and logs once", () => {
	const { ui, wrap } = fixture();
	const select = ui.select;
	let logs = 0;
	Object.freeze(ui);
	assert.equal(wrap("1.8.0", () => logs++), undefined);
	assert.equal(ui.select, select);
	assert.equal(fixture().wrap("1.8.0", () => logs++), undefined);
	assert.equal(logs, 1);
});
