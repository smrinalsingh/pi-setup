import type { Waiting } from "./waiting.ts";

export function hostedDialogNote(hosted: string | undefined, mode: string, waiting: Waiting | null) {
	if (hosted !== "1" || mode !== "rpc" || !waiting) return undefined;
	return { title: "A dialog was cancelled", text: Array.from(waiting.title).slice(0, 200).join("") };
}
