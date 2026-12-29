import type {
	AssistantMessageEvent,
	AssistantMessageEventStream,
	StreamOptions,
} from "@earendil-works/pi-ai";
import { classifyFailure, type FailureKind } from "./classify.js";
import { sleep, makeErrorEvent, isContentEvent, computeDelay } from "./core.js";
import type { ResilienceConfig } from "./config.js";

// ============================================================================
// lib/retry.ts —— 重试层（独立）
// 只做一件事：对「同一个模型」的一次请求做 attempt 循环（退避 + 首字看门狗）。
// 不知道虚拟模型、不知道链、不知道冷却、不碰呈现层。
// 输入 produce（单模型请求），输出 TryResult；由上层组合层决定后续。
// ============================================================================

export type TryResult =
	| { status: "success"; attempts: number; ttftMs?: number }
	| { status: "committed"; error: string; httpStatus?: number }
	| { status: "aborted" }
	| { status: "nonRetryable"; error: string; httpStatus?: number; kind: FailureKind }
	| { status: "exhausted"; error: string; attempts: number; httpStatus?: number; kind: FailureKind };

export interface TryHooks {
	onAttempt?: (attempt: number, max: number) => void;
	onRetryScheduled?: (attempt: number, max: number, why: string, delayMs: number) => void;
}

export interface RetryCounters {
	attempts: number;
	retried: number;
}

export interface RetryCoreDeps {
	retry: ResilienceConfig["retry"];
	ttft: ResilienceConfig["ttft"];
	stats?: RetryCounters;
}

export function createRetryCore(deps: RetryCoreDeps) {
	const { retry, ttft, stats } = deps;

	/**
	 * 单模型内重试。产出事件只有在「未产出任何内容」前才允许丢弃/重试；
	 * 一旦有内容放行，后续错误一律 committed（不重放）。
	 */
	async function tryModel(
		produce: (opts?: StreamOptions) => AssistantMessageEventStream | AsyncIterable<AssistantMessageEvent>,
		options: StreamOptions | undefined,
		out: AssistantMessageEventStream,
		hooks?: TryHooks,
	): Promise<TryResult> {
		const userSignal = options?.signal;
		const ttftMs = ttft.firstTokenTimeoutMs;
		let attempt = 0;

		for (;;) {
			attempt++;
			const attemptStart = Date.now();
			if (stats) stats.attempts++;
			hooks?.onAttempt?.(attempt, retry.maxAttempts);

			let emitted = false;
			let firstTokenMs: number | undefined;
			let timeoutFired = false;
			let emptyFired = false;
			let haveError = false;
			let done = false;
			let errorText = "";
			let attemptStatus: number | undefined;

			const prelude: AssistantMessageEvent[] = [];
			let flushed = false;

			const attemptController = new AbortController();
			const onUserAbort = () => attemptController.abort();
			if (userSignal) {
				if (userSignal.aborted) attemptController.abort();
				else userSignal.addEventListener("abort", onUserAbort, { once: true });
			}

			const attemptOptions: StreamOptions = {
				...options,
				signal: attemptController.signal,
				onResponse: (resp: any, m: any) => {
					attemptStatus = resp?.status;
					return (options as any)?.onResponse?.(resp, m);
				},
			};

			const timer = ttftMs > 0
				? setTimeout(() => { timeoutFired = true; attemptController.abort(); }, ttftMs)
				: undefined;

			try {
				const src = produce(attemptOptions) as any;
				for await (const ev of src as AsyncIterable<AssistantMessageEvent>) {
					if (ev.type === "done") {
						if (!flushed) { for (const p of prelude) out.push(p); flushed = true; }
						out.push(ev);
						done = true;
						break;
					}
					if (ev.type === "error") {
						errorText = ev.error.errorMessage ?? "provider error";
						haveError = true;
						break;
					}
					if (!flushed && !isContentEvent(ev)) {
						prelude.push(ev);
						continue;
					}
					if (!flushed) { for (const p of prelude) out.push(p); flushed = true; }
					if (!emitted && isContentEvent(ev)) {
						emitted = true;
						firstTokenMs = Date.now() - attemptStart;
						// 首字到达 → 立刻停掉看门狗，避免正常长回复被砍
						if (timer) clearTimeout(timer);
					}
					out.push(ev);
				}
			} catch (err) {
				errorText = err instanceof Error ? err.message : String(err);
				haveError = true;
			} finally {
				userSignal?.removeEventListener("abort", onUserAbort);
				if (timer) clearTimeout(timer);
			}

			if (userSignal?.aborted) return { status: "aborted" };

			if (done && !haveError && emitted) {
				return { status: "success", attempts: attempt, ttftMs: firstTokenMs };
			}

			if (emitted) {
				return { status: "committed", error: haveError ? errorText : "流中断（已产出内容）", httpStatus: attemptStatus };
			}

			if (done && !haveError) {
				emptyFired = true;
				errorText = "空响应";
			}
			if (timeoutFired) {
				errorText = `首字超时（${Math.round(ttftMs / 1000)}s 无响应）`;
			}

			const cls = timeoutFired || emptyFired
				? { kind: "timeout" as FailureKind, retryable: true }
				: classifyFailure(errorText, attemptStatus, {
						retryStatus: retry.retryStatus,
						fatalStatus: retry.fatalStatus,
						retryKeywords: retry.retryKeywords,
						fatalKeywords: retry.fatalKeywords,
					});

			if (!cls.retryable) {
				return { status: "nonRetryable", error: errorText, httpStatus: attemptStatus, kind: cls.kind };
			}

			if (attempt >= retry.maxAttempts) {
				return { status: "exhausted", error: errorText, attempts: attempt, httpStatus: attemptStatus, kind: cls.kind };
			}

			if (stats) stats.retried++;
			const delay = computeDelay(retry, attempt);
			const why = timeoutFired
				? `首字 ${Math.round(ttftMs / 1000)}s 无响应`
				: emptyFired ? "空响应" : `错误${attemptStatus !== undefined ? `(HTTP ${attemptStatus})` : ""}`;
			hooks?.onRetryScheduled?.(attempt, retry.maxAttempts, why, delay);
			await sleep(delay, userSignal);
			if (userSignal?.aborted) return { status: "aborted" };
		}
	}

	return { tryModel };
}

export type RetryCore = ReturnType<typeof createRetryCore>;
