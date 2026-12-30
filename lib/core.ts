import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { ResilienceConfig } from "./config.js";

// ============================================================================
// lib/core.ts —— 纯工具函数
// ============================================================================

export type ModelInfo = { provider: string; id: string } | undefined;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const t = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
	});
}

export function makeErrorEvent(message: string): AssistantMessageEvent {
	return {
		type: "error",
		reason: "error",
		error: {
			role: "assistant",
			api: "",
			provider: "",
			model: "",
			timestamp: Date.now(),
			stopReason: "error",
			errorMessage: message,
			content: [],
			// pi 的 FooterComponent.getSessionStats 会读 msg.usage.input，缺 usage 会崩
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				reasoning: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} as unknown as AssistantMessage,
	} as AssistantMessageEvent;
}

/** 首个真实内容事件：非空 text/thinking/toolcall delta */
export function isContentEvent(ev: AssistantMessageEvent): boolean {
	return (
		(ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "toolcall_delta") &&
		((ev as { delta?: string }).delta?.length ?? 0) > 0
	);
}

export function debug(msg: string): void {
	if (process.env.PI_CHAINS_DEBUG) console.warn(`[pi-chains] ${msg}`);
}

export function keyOf(m: { provider: string; id: string }): string {
	return `${m.provider}/${m.id}`;
}

/** "provider/model" -> { provider, id }（只按第一个 / 切，model id 可含 /） */
export function parseModelRef(spec: string): { provider: string; id: string } | undefined {
	const s = String(spec ?? "").trim();
	const i = s.indexOf("/");
	if (i <= 0 || i === s.length - 1) return undefined;
	return { provider: s.slice(0, i), id: s.slice(i + 1) };
}

export function computeDelay(retry: ResilienceConfig["retry"], attempt: number): number {
	const safeAttempt = Math.max(1, attempt);
	const safeMultiplier = Math.max(1, retry.backoff.multiplier);
	let delay = retry.backoff.baseDelayMs * safeMultiplier ** Math.min(safeAttempt - 1, 10);
	delay = Math.min(delay, retry.backoff.maxDelayMs);
	if (retry.backoff.jitter > 0) {
		delay = Math.max(0, Math.round(delay * (1 + retry.backoff.jitter * (Math.random() * 2 - 1))));
	}
	return delay;
}
