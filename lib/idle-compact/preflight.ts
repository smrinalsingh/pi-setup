import {
	DEFAULT_COMPACTION_SETTINGS, type ExtensionAPI, type ExtensionContext, findCutPoint,
	type SessionMessageEntry, SettingsManager,
} from "@earendil-works/pi-coding-agent";

export function hasCompactableHistory(manager: Pick<ExtensionContext["sessionManager"], "getLeafEntry" | "buildSessionProjection">,
	model: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "id">, getPiSettings: ExtensionAPI["getSettings"]): boolean {
	if (manager.getLeafEntry()?.type === "compaction") return false;

	let keepRecentTokens = DEFAULT_COMPACTION_SETTINGS.keepRecentTokens;
	try { keepRecentTokens = SettingsManager.inMemory(getPiSettings()).getCompactionKeepRecentTokens(model); }
	catch { /* The settings snapshot is unavailable or unusable. */ }

	// Use the edited, retained branch. The previous summary is not new conversation to summarize.
	const entries: SessionMessageEntry[] = manager.buildSessionProjection().entries.flatMap(({ sourceEntry, messages }) =>
		sourceEntry.type === "compaction" ? [] : messages.map(message => ({
			type: "message", id: sourceEntry.id, parentId: sourceEntry.parentId, timestamp: sourceEntry.timestamp, message,
		})));
	if (!entries.length) return false;
	const { firstKeptEntryIndex } = findCutPoint(entries, 0, entries.length, keepRecentTokens);
	// When pi splits a turn, the history plus the split-turn prefix still covers this same range.
	return entries.slice(0, firstKeptEntryIndex).some(({ message }) => message.role !== "system");
}
