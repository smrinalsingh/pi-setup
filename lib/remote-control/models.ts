// Which models the hub may list and switch to (DESIGN.md §6.3 get_models, set_model). No pi imports.

type ModelRef = { provider: string; id: string };

/** The session's scoped models when it has any (`--models`, `enabledModels`), else every available model. */
export function selectableModels<M extends ModelRef>(scoped: { model: M }[] | undefined, available: () => M[]): { scoped: boolean; list: M[] } {
	const list = (scoped ?? []).map((s) => s.model);
	return list.length ? { scoped: true, list } : { scoped: false, list: available() };
}

/** Why `set_model` must refuse `m`, or undefined. A session with scoped models only switches among them. */
export function modelRefusal(m: ModelRef, selectable: { scoped: boolean; list: ModelRef[] }): string | undefined {
	if (!selectable.scoped) return undefined;
	if (selectable.list.some((s) => s.provider === m.provider && s.id === m.id)) return undefined;
	return `${m.provider}/${m.id} is not one of this session's scoped models`;
}
