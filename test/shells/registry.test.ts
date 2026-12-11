import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { ShellRegistry } from "../../lib/shells/registry.ts";
import { messageText } from "../../lib/shells/wakes.ts";
import { ShellSession } from "../../lib/shells/runner.ts";
import { startInfo } from "../../lib/shells/jobs.ts";
import { FakeClock } from "./fake-clock.ts";
test("registry: stable owner across reload, bounded handoff, no cross-manager/id adoption", async () => {
	const c = new FakeClock(),
		reg = new ShellRegistry(c, undefined, 50),
		a = { getSessionId: () => "id" },
		b = { ...a };
	const bind = reg.acquire(a),
		view = reg.get(a);
	const other = reg.acquire(b);
	assert.notEqual(other, bind);
	assert.deepEqual(Object.keys(view!).sort(), ["assignId", "background", "calls", "foreground", "holdCount", "list", "read", "stop", "subscribe"]);
	await reg.release(a, bind, true);
	bind.session.wakes.ended(startInfo("s1", { command: "x" }, 0), "tail");
	c.tick(30);
	assert.equal(reg.acquire(a), bind);
	const delivered: boolean[] = [];
	bind.bind((_, trigger) => delivered.push(trigger));
	c.tick(50);
	assert.deepEqual(delivered, [true]);
	await reg.release(a, bind, true);
	c.tick(50);
	assert.equal(reg.get(a), undefined);
	const clean = reg.acquire(a);
	assert.notEqual(clean, bind);
	assert.deepEqual(clean.session.view.list(), []);
	await reg.release(a, clean, false);
	await reg.release(b, other, false);
});
test("binding: hold while compacting/settling; append after abort across reload until a user prompt, not another custom run", async () => {
	const c = new FakeClock(),
		reg = new ShellRegistry(c),
		m = { getSessionId: () => "id" },
		bind = reg.acquire(m),
		sent: boolean[] = [];
	const send = (_: unknown, trigger: boolean) => sent.push(trigger);
	bind.bind(send);
	const wake = () => {
		bind.session.wakes.ended(startInfo("s1", { command: "x" }, 0), "tail");
		c.tick(5);
	};
	bind.compact(true);
	bind.compact(true);
	wake();
	assert.deepEqual(sent, []);
	bind.compact(false);
	c.tick(5);
	assert.deepEqual(sent, []);
	bind.compact(false);
	c.tick(0);
	assert.deepEqual(sent, [true]);
	bind.compact(true);
	wake();
	assert.equal(sent.length, 1);
	bind.compact(false);
	c.tick(0);
	bind.agentEnd(true);
	wake();
	assert.equal(sent.length, 2);
	bind.agentSettled(true);
	c.tick(0);
	assert.equal(sent.at(-1), false);
	await reg.release(m, bind, true);
	reg.acquire(m).bind(send);
	bind.agentStart();
	wake();
	bind.agentSettled(false);
	c.tick(0);
	assert.equal(sent.at(-1), false);
	bind.ownerPrompt();
	wake();
	assert.equal(sent.at(-1), true);
	await reg.release(m, bind, false);
});

test("registry: 60s production handoff; a late acquire before the timer runs cannot adopt, close or invalidate the new owner", async () => {
	const c = new FakeClock(),
		closed: ShellSession[] = [];
	class ObservedSession extends ShellSession {
		override async close() {
			closed.push(this);
			await super.close();
		}
	}
	const registry = new ShellRegistry(c, (ids) => new ObservedSession(c, undefined, undefined, ids));
	const manager = { getSessionId: () => "same" },
		old = registry.acquire(manager);
	await registry.release(manager, old, true);
	c.tick(59999);
	assert.equal(registry.get(manager), old.session.view);
	c.time++; // busy event loop: deadline reached, cleanup timer not dispatched yet
	assert.equal(registry.get(manager), undefined);
	const fresh = registry.acquire(manager);
	assert.notEqual(fresh, old);
	assert.deepEqual(fresh.session.view.list(), []);
	assert.deepEqual(closed, []);
	c.tick(0);
	assert.deepEqual(closed, [old.session]);
	assert.equal(registry.get(manager), fresh.session.view);
	await registry.release(manager, fresh, false);
});

test("registry: expired takeover cannot reuse a saved id to read or stop a different command", async (t) => {
	const c = new FakeClock(),
		registry = new ShellRegistry(c, undefined, 50);
	const manager = { getSessionId: () => "same" },
		old = registry.acquire(manager);
	const launch = { shell: "/bin/bash", args: ["-c"], cwd: tmpdir(), env: { PATH: "/usr/bin:/bin" } };
	const a = await old.session.start({ command: "echo old; exec sleep 30" }, launch);
	await registry.release(manager, old, true);
	c.tick(50);
	const fresh = registry.acquire(manager);
	t.after(() => registry.release(manager, fresh, false));
	const b = await fresh.session.start({ command: "echo new; exec sleep 30" }, launch);
	assert.notEqual(b.id, a.id);
	assert.throws(() => fresh.session.view.read(a.id), /Unknown shell/);
	await assert.rejects(fresh.session.view.stop(a.id), /Unknown shell/);
	assert.equal(fresh.session.view.read(b.id).state, "running");
	await registry.release(manager, fresh, false);
	const reopenedManager = { ...manager }, reopened = registry.acquire(reopenedManager);
	t.after(() => registry.release(reopenedManager, reopened, false));
	assert.deepEqual(reopened.session.view.list(), []);
	assert.equal((await reopened.session.start({ command: "echo resumed" }, launch)).id, "s3");
});

test("binding: eight staggered monitors share one turn budget across reload; owner alone rearms it", async () => {
	const c = new FakeClock(), registry = new ShellRegistry(c, undefined, 1000, 3);
	const m = { getSessionId: () => "eight" }, b = registry.acquire(m);
	const delivered: { trigger: boolean; text: string }[] = [];
	const attach = () => registry.acquire(m).bind((n, trigger, warning) => {
		delivered.push({ trigger, text: messageText(n, warning) });
	});
	attach();
	for (let i = 0; i < 8; i++) {
		if (i === 2) {
			await registry.release(m, b, true);
			attach();
		}
		b.session.wakes.lines(startInfo(`s${i + 1}`, { command: "monitor", wake: "lines" }, 0), ["line"]);
		c.tick(1000);
	}
	assert.deepEqual(delivered.map((d) => d.trigger), [true, true, true, false, false, false, false, false]);
	assert.match(delivered[3].text, /budget/i);
	assert.equal(delivered.filter((d) => /budget/i.test(d.text)).length, 1);
	b.ownerPrompt();
	b.session.wakes.ended(startInfo("s9", { command: "next" }, 0), "");
	c.tick(0);
	assert.equal(delivered.at(-1)?.trigger, true);
	await registry.release(m, b, false);
});
test("binding: check live idle at dispatch; recheck a still-pending exit without new output", async () => {
	const c = new FakeClock(), registry = new ShellRegistry(c);
	const m = { getSessionId: () => "dispatch" }, b = registry.acquire(m);
	const sent: boolean[] = [];
	let idle = true;
	b.bind((_, trigger) => sent.push(trigger), () => idle);
	b.session.wakes.ended(startInfo("s1", { command: "x" }, 0), "tail");
	idle = false;
	c.tick(2000);
	assert.deepEqual(sent, []);
	assert.equal(c.timers.size, 1);
	idle = true;
	c.tick(1000);
	assert.deepEqual(sent, [true]);
	await registry.release(m, b, false);
	assert.equal(c.timers.size, 0);
});
