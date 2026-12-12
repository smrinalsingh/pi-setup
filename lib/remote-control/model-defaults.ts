// Effective startup defaults, separate from the running session's selectors (§31).
import type { SettingsManager } from "@earendil-works/pi-coding-agent";

export const MODEL_DEFAULTS_CAP = "model_defaults";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type DefaultThinkingLevel = typeof THINKING_LEVELS[number];
type ModelRef = { provider: string; id: string };
type ScopedModel<M> = { model: M; thinkingLevel?: DefaultThinkingLevel };
type ModelDefaults = { model: ModelRef | null; thinking: DefaultThinkingLevel | null; thinkingLevels: DefaultThinkingLevel[] };

type DefaultsSettings = Pick<SettingsManager, "getSettings" | "getGlobalSettings" | "getProjectSettings" | "getEnabledModels" | "drainErrors" | "flush" |
	"setDefaultModelAndProvider" | "setDefaultThinkingLevel" | "setModelThinkingLevel" | "removeModelThinkingLevel">;
type DefaultsDeps<M extends ModelRef> = {
	openSettings: () => DefaultsSettings;
	available: () => readonly M[];
	announced: () => readonly ModelRef[];
	resolveScope: (patterns: string[], available: readonly M[]) => Promise<readonly ScopedModel<M>[]>;
	thinkingLevels: (model: M) => DefaultThinkingLevel[];
	clampThinking: (model: M, level: DefaultThinkingLevel) => DefaultThinkingLevel;
};

const sameModel = (a: ModelRef, b: ModelRef | null | undefined) => a.provider === b?.provider && a.id === b?.id;
const levelIsKnown = (value: unknown): value is DefaultThinkingLevel => THINKING_LEVELS.some(level => value === level);
const empty: ModelDefaults = { model: null, thinking: null, thinkingLevels: [] };
const DEFAULT_CHANGED = "The default model changed. Check the picker and try again.";
const SAVE_FAILED = "Pi could not save the default. Check the settings on this machine.";
const SAVE_CONFLICT = "Pi's settings changed while saving. Check the picker and try again.";

type ThinkingMap = NonNullable<ReturnType<DefaultsSettings["getGlobalSettings"]>["modelThinkingLevels"]>;

function restoreOtherLevels(settings: DefaultsSettings, before: ThinkingMap, after: ThinkingMap, chosen: string) {
	let changed = false;
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (key === chosen || before[key] === after[key]) continue;
		const slash = key.indexOf("/");
		if (slash > 0 && slash < key.length - 1) {
			const provider = key.slice(0, slash), id = key.slice(slash + 1);
			if (before[key] !== undefined) settings.setModelThinkingLevel(provider, id, before[key]);
			else settings.removeModelThinkingLevel(provider, id);
		}
		changed = true;
	}
	return changed;
}

export async function modelDefaultsCommand<M extends ModelRef>(
	cmd: { t: unknown; provider?: unknown; id?: unknown; level?: unknown }, deps: DefaultsDeps<M>,
): Promise<ModelDefaults> {
	function open() {
		const settings = deps.openSettings();
		if (settings.drainErrors().length) throw new Error("Pi could not read its default settings. Check the settings on this machine.");
		return settings;
	}
	async function read() {
		const settings = open();
		const effective = settings.getSettings(), project = settings.getProjectSettings();
		const available = deps.available(), patterns = settings.getEnabledModels();
		const scope = patterns?.length ? await deps.resolveScope(patterns, available) : [];
		const allowed = scope.length ? scope.map(row => row.model) : available;
		const selected = allowed.find(model => model.provider === effective.defaultProvider && model.id === effective.defaultModel);
		let data = empty;
		const key = selected && `${selected.provider}/${selected.id}`;
		const perModel = key ? effective.modelThinkingLevels?.[key] : undefined;
		const pin = selected && scope.find(row => sameModel(row.model, selected))?.thinkingLevel;
		if (selected) {
			const preferred = pin ?? perModel ?? effective.defaultThinkingLevel;
			data = { model: { provider: selected.provider, id: selected.id }, thinkingLevels: deps.thinkingLevels(selected),
				thinking: deps.clampThinking(selected, levelIsKnown(preferred) ? preferred : "medium") };
		}
		return { settings, effective, project, allowed, data, pin, perModel, key, patterns };
	}

	if (cmd.t === "set_default_model" && !deps.announced().some(model => model.provider === cmd.provider && model.id === cmd.id)) {
		throw new Error("Choose a model from this session's list.");
	}
	const snapshot = await read();
	const { effective, project, allowed, data, pin, perModel, key, patterns } = snapshot;
	let settings = snapshot.settings;
	let before: ThinkingMap | undefined;
	if (cmd.t === "get_model_defaults") return data;
	let confirms: (saved: ModelDefaults) => boolean;
	if (cmd.t === "set_default_model") {
		const model = allowed.find(model => model.provider === cmd.provider && model.id === cmd.id);
		if (!model) throw new Error("This model is not available for new sessions in this folder.");
		if (sameModel(model, data.model)) return data;
		if (Object.hasOwn(project, "defaultProvider") || Object.hasOwn(project, "defaultModel")) {
			throw new Error("This folder's settings specify the default model. Change it in the folder's Pi settings.");
		}
		settings.setDefaultModelAndProvider(model.provider, model.id);
		confirms = saved => sameModel(model, saved.model);
	} else if (cmd.t === "set_default_thinking") {
		const level = cmd.level;
		if (!data.model || data.model.provider !== cmd.provider || data.model.id !== cmd.id) throw new Error(DEFAULT_CHANGED);
		if (!levelIsKnown(level) || !data.thinkingLevels.includes(level)) throw new Error("Choose a thinking level listed for the default model.");
		// Pi 1.8.0 replaces the whole global map. Reload just before invoking either setter.
		settings = open();
		const fresh = settings.getSettings(), folder = settings.getProjectSettings();
		if (fresh.defaultProvider !== effective.defaultProvider || fresh.defaultModel !== effective.defaultModel) throw new Error(DEFAULT_CHANGED);
		if (JSON.stringify(settings.getEnabledModels()) !== JSON.stringify(patterns)) throw new Error(SAVE_CONFLICT);
		const freshLevel = fresh.modelThinkingLevels?.[key!];
		if (freshLevel !== perModel || fresh.defaultThinkingLevel !== effective.defaultThinkingLevel) throw new Error(SAVE_CONFLICT);
		if (data.thinking === level) return data;
		if (pin !== undefined) throw new Error("Pi's settings fix the thinking level for this model (enabledModels).");
		if (freshLevel != null) {
			if (Object.hasOwn(folder.modelThinkingLevels ?? {}, key!)) {
				throw new Error("This folder's Pi settings specify the thinking level for this model. Change it there.");
			}
			before = settings.getGlobalSettings().modelThinkingLevels ?? {};
			settings.setModelThinkingLevel(data.model.provider, data.model.id, level);
		} else {
			if (Object.hasOwn(folder, "defaultThinkingLevel")) {
				throw new Error("This folder's Pi settings specify the default thinking level. Change it there.");
			}
			settings.setDefaultThinkingLevel(level);
		}
		confirms = saved => sameModel(data.model!, saved.model) && saved.thinking === level;
	} else throw new Error("bad_request");

	await settings.flush();
	if (settings.drainErrors().length) throw new Error(SAVE_FAILED);
	if (before) {
		const readback = open();
		if (restoreOtherLevels(readback, before, readback.getGlobalSettings().modelThinkingLevels ?? {}, key!)) {
			await readback.flush();
			if (readback.drainErrors().length) throw new Error(SAVE_FAILED);
			throw new Error(SAVE_CONFLICT);
		}
	}
	const saved = (await read()).data;
	if (!confirms(saved)) throw new Error(SAVE_CONFLICT);
	return saved;
}
