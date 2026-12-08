const MAX_WAITING_GESTURES = 4;

type Capture = (signal: AbortSignal) => Promise<void>;

export class CaptureQueue {
	private active?: AbortController;
	private waiting: Capture[] = [];

	add(capture: Capture): boolean {
		if (this.waiting.length === MAX_WAITING_GESTURES) return false;
		this.waiting.push(capture);
		this.startNext();
		return true;
	}

	cancel(): boolean {
		const pending = !!this.waiting.length || this.active?.signal.aborted === false;
		this.waiting.length = 0;
		this.active?.abort();
		return pending;
	}

	private startNext(): void {
		if (this.active) return;
		const capture = this.waiting.shift();
		if (!capture) return;
		const { signal } = this.active = new AbortController();
		// Leave the terminal listener before starting work, and keep the slot until it actually finishes.
		void Promise.resolve().then(() => {
			if (!signal.aborted) return capture(signal);
		}).finally(() => {
			this.active = undefined;
			this.startNext();
		});
	}
}
