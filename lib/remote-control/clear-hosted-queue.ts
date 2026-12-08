import { randomBytes } from "node:crypto";
import type { QueueTexts } from "./pending-messages.ts";

export const CLEAR_HOSTED_QUEUE = "remote-control:clear-queue";
export const clearQueueIdOK = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{24}$/.test(id);
export function queueTexts(value: unknown): QueueTexts | undefined {
	if (!value || typeof value !== "object") return;
	const { steering, followUp } = value as QueueTexts;
	if (Array.isArray(steering) && steering.every(text => typeof text === "string") &&
		Array.isArray(followUp) && followUp.every(text => typeof text === "string")) return { steering, followUp };
}

export function clearHostedQueue(channel: Pick<NodeJS.Process, "connected" | "send" | "on" | "off">, timeoutMs = 3000): Promise<QueueTexts> {
	return new Promise((resolve, reject) => {
		if (!channel.connected || !channel.send) return reject(new Error("hosted queue is not available"));
		const id = randomBytes(12).toString("hex");
		const finish = (queue?: QueueTexts) => {
			clearTimeout(timer);
			channel.off("message", reply);
			channel.off("disconnect", unavailable);
			if (queue) resolve(queue);
			else reject(new Error("could not clear the hosted queue"));
		};
		const unavailable = () => finish();
		const reply = (message: unknown) => {
			const r = message as { t?: unknown; id?: unknown; queue?: unknown } | null;
			if (r?.t === CLEAR_HOSTED_QUEUE && r.id === id) finish(queueTexts(r.queue));
		};
		const timer = setTimeout(unavailable, timeoutMs);
		channel.on("message", reply);
		channel.on("disconnect", unavailable);
		try { channel.send({ t: CLEAR_HOSTED_QUEUE, id }, error => { if (error) unavailable(); }); }
		catch { unavailable(); }
	});
}
