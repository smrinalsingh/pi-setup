import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelDefaultsCommand, type DefaultThinkingLevel } from '../../lib/remote-control/model-defaults.ts';

const first = { provider: 'local', id: 'first' }, second = { provider: 'local', id: 'second' };
const key = 'local/first';
const normal = { defaultProvider: first.provider, defaultModel: first.id, defaultThinkingLevel: 'low' as const };
const read = { t: 'get_model_defaults' };
const model = { t: 'set_default_model', ...second };
const high = { t: 'set_default_thinking', ...first, level: 'high' };
const options: DefaultThinkingLevel[] = ['off', 'low', 'medium', 'high'];

type Settings = {
	defaultProvider?: string; defaultModel?: string; defaultThinkingLevel?: DefaultThinkingLevel;
	modelThinkingLevels?: Record<string, DefaultThinkingLevel>; enabledModels?: string[];
	[key: string]: unknown;
};

function fixture(global: Settings, project: Settings = {}, { pin, beforeFlush, afterFlush, onScope, scoped, fail }: {
	pin?: DefaultThinkingLevel; beforeFlush?: () => void; afterFlush?: (changes: Settings) => void; onScope?: () => void; scoped?: boolean; fail?: boolean;
} = {}) {
	const deps = {
		available: () => [first, second], announced: () => [first, second],
		resolveScope: async () => { onScope?.(); return scoped ? [{ model: first, thinkingLevel: pin }] : []; },
		thinkingLevels: () => options,
		clampThinking: (_: typeof first, level: DefaultThinkingLevel) => options.includes(level) ? level : 'high' as const,
		openSettings: () => {
			const loaded = structuredClone(global);
			const effective = { ...loaded, ...project, modelThinkingLevels: { ...loaded.modelThinkingLevels, ...project.modelThinkingLevels } };
			let changes: Settings = {}, errors: { error: Error; scope: 'global' }[] = [];
			return {
				getSettings: () => effective, getGlobalSettings: () => structuredClone({ ...loaded, ...changes }), getProjectSettings: () => project, getEnabledModels: () => effective.enabledModels,
				drainErrors: () => errors.splice(0),
				setDefaultModelAndProvider(provider: string, id: string) { changes = { defaultProvider: provider, defaultModel: id }; },
				setDefaultThinkingLevel(level: DefaultThinkingLevel) { changes = { defaultThinkingLevel: level }; },
				setModelThinkingLevel(provider: string, id: string, level: DefaultThinkingLevel) {
					changes = { modelThinkingLevels: { ...(changes.modelThinkingLevels ?? loaded.modelThinkingLevels), [`${provider}/${id}`]: level } };
				},
				removeModelThinkingLevel(provider: string, id: string) {
					const map = { ...(changes.modelThinkingLevels ?? loaded.modelThinkingLevels) };
					delete map[`${provider}/${id}`];
					changes.modelThinkingLevels = map;
				},
				async flush() {
					beforeFlush?.();
					if (fail) errors.push({ error: new Error('disk full'), scope: 'global' });
					else { Object.assign(global, changes); afterFlush?.(changes); }
				},
			};
		},
	};
	return { deps, run: (cmd: typeof model | typeof high | typeof read) => modelDefaultsCommand(cmd, deps) };
}

test('modelDefaultsCommand saves the pair via Pi while unrelated and concurrently written keys survive', async () => {
	const global = { ...normal, theme: 'dark', tools: { unchanged: true } };
	const f = fixture(global, {}, { beforeFlush: () => { global.theme = 'light'; } });
	assert.deepEqual(await f.run(model), { model: second, thinking: 'low', thinkingLevels: options });
	assert.deepEqual(global, { ...normal, defaultModel: second.id, theme: 'light', tools: { unchanged: true } });
});

test('modelDefaultsCommand saves plain thinking without altering the default model', async () => {
	const global = { ...normal, unrelated: 'keep' };
	assert.deepEqual(await fixture(global).run(high), { model: first, thinking: 'high', thinkingLevels: options });
	assert.deepEqual(global, { ...normal, defaultThinkingLevel: 'high', unrelated: 'keep' });
});

test('modelDefaultsCommand writes the winning global per-model level and leaves other model levels alone', async () => {
	const global: Settings = { ...normal, modelThinkingLevels: { [key]: 'medium', 'local/second': 'off' } };
	const f = fixture(global, { defaultThinkingLevel: 'off' });
	assert.equal((await f.run(read)).thinking, 'medium');
	assert.equal((await f.run(high)).thinking, 'high');
	assert.equal(global.defaultThinkingLevel, 'low');
	assert.deepEqual(global.modelThinkingLevels, { [key]: 'high', 'local/second': 'off' });
});

test('modelDefaultsCommand marks a scoped level but never rewrites enabledModels', async () => {
	const global: Settings = { ...normal, enabledModels: ['local/first:medium'], modelThinkingLevels: { [key]: 'off' } };
	const f = fixture(global, {}, { scoped: true, pin: 'medium' });
	assert.equal((await f.run(read)).thinking, 'medium');
	await assert.rejects(f.run(high), /enabledModels/);
	await assert.rejects(f.run(model), /not available for new sessions/);
	assert.deepEqual(global, { ...normal, enabledModels: ['local/first:medium'], modelThinkingLevels: { [key]: 'off' } });
});

test('modelDefaultsCommand shows trusted project settings and refuses writes to any winning project key', async () => {
	for (const [project, expectedModel, expectedLevel, cmd] of [
		[{ defaultProvider: 'local', defaultModel: 'second' }, second, 'low', { t: 'set_default_model', ...first }],
		[{ defaultThinkingLevel: 'medium' }, first, 'medium', high],
		[{ modelThinkingLevels: { [key]: 'off' } }, first, 'off', high],
	] as const) {
		const global = { ...normal };
		const f = fixture(global, project);
		assert.deepEqual(await f.run(read), { model: expectedModel, thinking: expectedLevel, thinkingLevels: options });
		await assert.rejects(f.run(cmd), /folder's/);
		assert.deepEqual(global, normal);
	}
});

test('modelDefaultsCommand refuses unannounced ids, invalid or unsupported levels, and write failures', async () => {
	const global = { ...normal };
	const { deps, run } = fixture(global);
	await assert.rejects(modelDefaultsCommand(model, { ...deps, announced: () => [first] }), /session's list/);
	for (const level of ['bogus', 'max', ['high']]) {
		await assert.rejects(modelDefaultsCommand({ ...high, level }, deps), /thinking level listed/);
	}
	await assert.rejects(run({ ...model, id: 'unknown/model' }), /session's list/);
	await assert.rejects(fixture(global, {}, { fail: true }).run(high), /could not save/);
	assert.deepEqual(global, normal);
});

test('modelDefaultsCommand does not guess the automatic model and clamps a known default', async () => {
	const global: Settings = { defaultThinkingLevel: 'max' };
	const f = fixture(global);
	assert.deepEqual(await f.run(read), { model: null, thinking: null, thinkingLevels: [] });
	await assert.rejects(f.run(high), /default model changed/);
	assert.equal((await f.run(model)).thinking, 'high');
});


test('modelDefaultsCommand reloads the map before writing and repairs a changed sibling on readback', async () => {
	const sibling = 'local/second';
	const global: Settings = { ...normal, enabledModels: ['local/*'], modelThinkingLevels: { [key]: 'low', [sibling]: 'off' } };
	let firstRead = true, firstWrite = true;
	const f = fixture(global, {}, {
		onScope: () => {
			if (firstRead) { firstRead = false; global.modelThinkingLevels![sibling] = 'medium'; }
		},
		afterFlush: changes => {
			if (!firstWrite) return;
			firstWrite = false;
			assert.equal(changes.modelThinkingLevels?.[sibling], 'medium', 'the fresh read picked up the other edit');
			global.modelThinkingLevels = { [key]: 'high', [sibling]: 'off' };
		},
	});
	await assert.rejects(f.run(high), /settings changed while saving/);
	assert.equal(global.modelThinkingLevels![sibling], 'medium', 'restore the last observed sibling value');
});

test('modelDefaultsCommand refuses thinking from a picker showing the previous default model', async () => {
	const global = { ...normal, defaultModel: second.id, modelThinkingLevels: { [key]: 'low', 'local/second': 'medium' } };
	await assert.rejects(fixture(global).run(high), /default model changed/);
	assert.deepEqual(global.modelThinkingLevels, { [key]: 'low', 'local/second': 'medium' });
});
