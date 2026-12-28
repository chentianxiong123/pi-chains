/**
 * test/fake-stream.ts —— 可控 AssistantMessageEventStream（单元层用，全部假流）
 */
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";

export const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	reasoning: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function startEvent(): AssistantMessageEvent {
	return { type: "start" } as AssistantMessageEvent;
}

export function textDelta(text: string): AssistantMessageEvent {
	return { type: "text_delta", delta: text } as AssistantMessageEvent;
}

export function doneEvent(): AssistantMessageEvent {
	return {
		type: "done",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [],
			usage: zeroUsage,
		},
	} as unknown as AssistantMessageEvent;
}

export function errorEvent(message: string): AssistantMessageEvent {
	return {
		type: "error",
		reason: "error",
		error: {
			role: "assistant",
			stopReason: "error",
			errorMessage: message,
			content: [],
			usage: zeroUsage,
		} as unknown as AssistantMessage,
	} as AssistantMessageEvent;
}

export function scriptStream(events: AssistantMessageEvent[]): AsyncIterable<AssistantMessageEvent> {
	return (async function* () {
		for (const e of events) yield e;
	})();
}

export function failThenSuccess(failCount: number, errMsg = "HTTP 500", okText = "PONG"): AssistantMessageEvent[] {
	const evs: AssistantMessageEvent[] = [];
	for (let i = 0; i < failCount; i++) evs.push(errorEvent(errMsg));
	evs.push(textDelta(okText), doneEvent());
	return evs;
}

export interface TimedStep {
	delayMs?: number;
	event?: AssistantMessageEvent;
}

/** 按时间步进产出事件；若 signal aborted 立即 reject AbortError（模拟真实 HTTP stream 中断） */
export function timedStream(steps: TimedStep[], signal?: AbortSignal): AsyncIterable<AssistantMessageEvent> {
	return (async function* () {
		for (const step of steps) {
			if (step.delayMs && step.delayMs > 0) {
				await new Promise<void>((resolve, reject) => {
					if (signal?.aborted) { reject(new Error("AbortError: operation was aborted")); return; }
					const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, step.delayMs);
					const onAbort = () => { clearTimeout(t); reject(new Error("AbortError: operation was aborted")); };
					signal?.addEventListener("abort", onAbort, { once: true });
				});
			}
			if (signal?.aborted) throw new Error("AbortError: operation was aborted");
			if (step.event) yield step.event;
		}
	})();
}

/** 永不主动产出，仅在 signal aborted 时 reject（模拟卡死请求） */
export function hangingStream(signal?: AbortSignal): AsyncIterable<AssistantMessageEvent> {
	return (async function* () {
		await new Promise<void>((_resolve, reject) => {
			if (signal?.aborted) { reject(new Error("AbortError: operation was aborted")); return; }
			signal?.addEventListener("abort", () => reject(new Error("AbortError: operation was aborted")), { once: true });
		});
	})();
}
