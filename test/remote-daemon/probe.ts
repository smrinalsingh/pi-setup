// Loaded ONLY from the throwaway agent directory, not via daemon argv.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { IDLE_COMPACTION_STATE } from '../../lib/idle-compact/state.ts';
import { SUBAGENT_LIVENESS } from '../../lib/remote-control/subagent-holds.ts';
import { RELEASE_GATE } from '../../lib/remote-control/takeover.ts';
export default function (pi: any) {
	const record = (msg: string) => appendFileSync(join(process.env.PI_CODING_AGENT_DIR!, 'probe'), msg+'\n');
	let off: (() => void) | undefined;
	let unblock: (() => void) | undefined;
	let armSettled = false;
	const deferredUrl = process.env.TEST_DEFERRED_MODEL_URL;
	if (deferredUrl) pi.registerProvider('deferred-loopback', {
		baseUrl: deferredUrl, apiKey: 'test', api: 'openai-completions',
		models: [{ id: 'local', name: 'Local', reasoning: false, input: ['text'], contextWindow: 8192, maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
	});
	const block = (kind: string) => new Promise<void>(resolve => {
		unblock = resolve;
		process.send?.({ t: 'test-work-blocked', kind });
	});
	pi.on('session_start', (_e: unknown, c: any) => {
		if (process.env.PI_MANAGED_INSTALL_ROOT) throw Error('real managed install root reached the test session');
		record(`started ${process.pid}`);
		record(`argv ${JSON.stringify(process.argv.slice(2))}`);
		if (process.connected) {
			let activateOnCommit = false, active = false;
			let releaseProvider: (() => void) | undefined;
			const onMessage = (m: any) => {
				if (m?.t === 'test-idle-compaction') pi.events.emit(IDLE_COMPACTION_STATE, { sessionId: c.sessionManager.getSessionId(), state: m.state });
				if (m?.t === 'test-work-unblock') { unblock?.(); unblock = undefined; }
				if (m?.t === 'test-arm-settled') { armSettled = true; process.send?.({ t: 'test-settled-armed' }); }
				if (m?.t === 'test-liveness-on-commit') {
					activateOnCommit = true;
					const registry = (globalThis as any)[SUBAGENT_LIVENESS];
					releaseProvider = registry.register({ name: 'pi-subagents', sessionId: c.sessionManager.getSessionId(), isActive: () => active });
					process.send?.({ t: 'test-liveness-ready' });
				}
				if (m?.t === RELEASE_GATE && m.commit && activateOnCommit) { active = true; activateOnCommit = false; }
				if (m?.t === 'test-liveness-clear') { active = false; process.send?.({ t: 'test-liveness-cleared' }); }
			};
			// Simulate the provider seeing new work just as the commit check is reached.
			process.prependListener('message', onMessage);
			off = () => { process.off('message', onMessage); releaseProvider?.(); };
		}
	});
	pi.on('session_shutdown', () => off?.());
	pi.on('agent_settled', async (_e: unknown, c: any) => {
		if (!armSettled) return;
		armSettled = false;
		await block('settled');
		pi.unregisterProvider('deferred-loopback');
		await c.modelRegistry.refresh({ allowNetwork: false });
		process.send?.({ t: 'test-deferred-auth', provider: c.model?.provider, configured: c.modelRegistry.hasConfiguredAuth(c.model) });
	});
	pi.on('input', async (e: { text: string; images?: { data: string }[] }) => {
		if (e.text === 'hosted-deferred-no-auth') process.send?.({ t: 'test-deferred-input' });
		if (e.text.startsWith('hosted-size:')) {
			process.send?.({ t: 'test-prompt-size', text: Buffer.byteLength(e.text), image: e.images?.[0]?.data.length });
			return { action: 'handled' };
		}
		if (e.text !== 'hosted-block-input') return;
		await block('input');
		return { action: 'handled' };
	});
	pi.registerCommand('hosted-block-slash', { description: 'Block until the fixture releases this handler', handler: () => block('slash') });
	pi.registerCommand('hosted-dialogs', { description:'Exercise all RPC dialogs', handler:async (_: string, c: any) => {
		const results = [await c.ui.confirm('confirm?','test'),await c.ui.select('select?',['no']),await c.ui.input('input?'),await c.ui.editor('editor?','')];
		record(`dialog answers ${JSON.stringify(results)}`);
	} });
	pi.registerCommand('hosted-exit', { description:'Exercise a spontaneous clean exit', handler:async (_:string,c:any) => { c.shutdown(); } });
}
