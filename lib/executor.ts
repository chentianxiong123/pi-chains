import {
	createAssistantMessageEventStream,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { classifyFailure, type FailureKind } from "./classify.js";
import {
	sleep,
	makeErrorEvent,
	isContentEvent,
	debug,
	keyOf,
	computeDelay,
} from "./core.js";
import type { ResilienceConfig } from "./config.js";
import type { Health } from "./health.js";
import type { ChainItemView, Presenter } from "./present.js";

// ============================================================================
// lib/executor.ts —— 执行层
// 单模型内自行重试（退避 + 首字看门狗）；重试耗尽 → 该模型冷却 → 链上下一个模型
// 从 1 开始重新试。产出内容后绝不重放；用户 abort 立即停。
// ============================================================================

export interface ModelRef {
	provider: string;
	id: string;
}

export type TryResult =
	| { status: "success"; attempts: number }
	| { status: "committed"; error: string; httpStatus?: number }
	| { status: "aborted" }
	| { status: "nonRetryable"; error: string; httpStatus?: number; kind: FailureKind }
	| { status: "exhausted"; error: string; attempts: number; httpStatus?: number; kind: FailureKind };

export type Candidate = {
	key: string;
	label: string;
	model: ModelRef;
	produce: (opts?: StreamOptions) => AssistantMessageEventStream;
};

export interface SessionStats {
	attempts: number;
	retried: number;
	recovered: number;
	failedOver: number;
	switched: number;
	gaveUp: number;
}

export interface TryHooks {
	onAttempt?: (attempt: number, max: number) => void;
	onRetryScheduled?: (attempt: number, max: number, why: string, delayMs: number) => void;
}

export function createExecutor(deps: {
	config: ResilienceConfig;
	health: Health;
	presenter: Presenter;
	stats: SessionStats;
}) {
	const { config, health, presenter, stats } = deps;

	async function tryCandidate(
		produce: (opts?: StreamOptions) => AssistantMessageEventStream,
		model: ModelRef,
		options: StreamOptions | undefined,
		out: AssistantMessageEventStream,
		ctx: any,
		maxAttempts: number,
		hooks?: TryHooks,
	): Promise<TryResult> {
		const userSignal = options?.signal;
		const ttftMs = config.ttft.firstTokenTimeoutMs;
		let attempt = 0;

		for (;;) {
			attempt++;
			stats.attempts++;
			hooks?.onAttempt?.(attempt, maxAttempts);

			let emitted = false;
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
				const src = produce(attemptOptions);
				for await (const ev of src) {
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

			// 用户取消 → 永不重试
			if (userSignal?.aborted) return { status: "aborted" };

			// 成功
			if (done && !haveError && emitted) {
				return { status: "success", attempts: attempt };
			}

			// 已产出内容 → 不可重放
			if (emitted) {
				return { status: "committed", error: haveError ? errorText : "流中断（已产出内容）", httpStatus: attemptStatus };
			}

			// 空响应 / 首字超时
			if (done && !haveError) {
				emptyFired = true;
				errorText = "空响应";
			}
			if (timeoutFired) {
				errorText = `首字超时（${Math.round(ttftMs / 1000)}s 无响应）`;
			}

			const cls = timeoutFired || emptyFired
				? { kind: "timeout" as FailureKind, retryable: true }
				: classifyFailure(errorText, attemptStatus);

			if (!cls.retryable) {
				return { status: "nonRetryable", error: errorText, httpStatus: attemptStatus, kind: cls.kind };
			}

			if (attempt >= maxAttempts) {
				return { status: "exhausted", error: errorText, attempts: attempt, httpStatus: attemptStatus, kind: cls.kind };
			}

			stats.retried++;
			const delay = computeDelay(config.retry, attempt);
			const why = timeoutFired
				? `首字 ${Math.round(ttftMs / 1000)}s 无响应`
				: emptyFired ? "空响应" : `错误${attemptStatus !== undefined ? `(HTTP ${attemptStatus})` : ""}`;
			hooks?.onRetryScheduled?.(attempt, maxAttempts, why, delay);
			await sleep(delay, userSignal);
			if (userSignal?.aborted) return { status: "aborted" };
		}
	}

	function buildChain(
		model: ModelRef,
		candidates: ModelRef[],
		produce: (opts?: StreamOptions) => AssistantMessageEventStream,
		fallbackProduce: (m: ModelRef, opts?: StreamOptions) => AssistantMessageEventStream,
	): Candidate[] {
		const list = candidates.length > 0 ? candidates : [model];
		const dispatchedKey = keyOf(model);
		const idx = list.findIndex((c) => keyOf(c) === dispatchedKey);
		const ordered = idx >= 0
			? [...list.slice(idx), ...list.slice(0, idx)]
			: [model, ...list.filter((c) => keyOf(c) !== dispatchedKey)];

		const seen = new Set<string>();
		const chain: Candidate[] = [];
		for (const info of ordered) {
			const key = keyOf(info);
			if (seen.has(key)) continue;
			seen.add(key);
			chain.push({
				key,
				label: key,
				model: info,
				produce: key === dispatchedKey ? produce : (opts) => fallbackProduce(info, opts),
			});
		}
		return chain;
	}

	function resilienceStream(args: {
		produce: (opts?: StreamOptions) => AssistantMessageEventStream;
		model: ModelRef;
		candidates: ModelRef[];
		chainId?: string;
		fallbackProduce: (m: ModelRef, opts?: StreamOptions) => AssistantMessageEventStream;
		context: TranscriptContext;
		options?: StreamOptions;
		ctx: any;
	}): AssistantMessageEventStream {
		const { produce, model, candidates, chainId, fallbackProduce, options, ctx } = args;
		const out = createAssistantMessageEventStream();
		const chain = buildChain(model, candidates, produce, fallbackProduce);
		const views: ChainItemView[] = chain.map((c, i) => ({
			label: c.label,
			state: i === 0 ? "active" : "waiting",
			attempts: 0,
			max: config.retry.maxAttempts,
		}));
		const paint = () => presenter.update(ctx, { chainId: chainId ?? null, items: views.map((v) => ({ ...v })) });
		const setWorking = (m?: string) => presenter.setWorking(ctx, m);

		paint();

		(async () => {
			const errors: string[] = [];
			const skipped: string[] = [];

			for (let i = 0; i < chain.length; i++) {
				const cand = chain[i];
				views[i].state = "active";
				views[i].attempts = 0;
				views[i].note = undefined;
				paint();

				// 冷却中的后续候选直接跳过；第一个（route 选中的）总是试一次，避免全冷却死锁
				if (i > 0 && !health.isHealthy(cand.key)) {
					const secs = Math.ceil(health.remainingMs(cand.key) / 1000);
					views[i].state = "cooling";
					paint();
					skipped.push(`${cand.label}: 冷却中(还${secs}s)`);
					debug(`skip ${cand.label}: cooling (${secs}s)`);
					continue;
				}

				const res = await tryCandidate(
					cand.produce,
					cand.model,
					options,
					out,
					ctx,
					config.retry.maxAttempts,
					{
						onAttempt: (attempt, max) => {
							views[i].state = attempt > 1 ? "retrying" : "active";
							views[i].attempts = attempt;
							views[i].max = max;
							if (attempt === 1) views[i].note = undefined;
							paint();
							setWorking(`pi-try: 正在 ${cand.label}（${attempt}/${max}）`);
						},
						onRetryScheduled: (attempt, max, why, delayMs) => {
							views[i].state = "retrying";
							views[i].attempts = attempt;
							views[i].max = max;
							views[i].note = `${why}，等 ${Math.max(1, Math.round(delayMs / 1000))}s`;
							paint();
							setWorking(`pi-try: ${cand.label} 重试 ${attempt + 1}/${max}（${why}，等 ${Math.max(1, Math.round(delayMs / 1000))}s）`);
						},
					},
				);

				switch (res.status) {
					case "success": {
						views[i].state = "ok";
						views[i].attempts = res.attempts;
						views[i].note = res.attempts > 1 ? `重试 ${res.attempts - 1} 次` : undefined;
						paint();
						if (i > 0) stats.switched++;
						if (res.attempts > 1) stats.recovered++;
						health.markSuccess(cand.model);
						presenter.announce("recovered", cand.label, res.attempts, ctx);
						setWorking(undefined);
						out.end();
						return;
					}
					case "aborted": {
						views[i].state = "failed";
						views[i].note = "用户取消";
						paint();
						stats.gaveUp++;
						setWorking(undefined);
						// 不冷却、不切下一个
						out.push(makeErrorEvent("已由用户取消"));
						return;
					}
					case "committed": {
						views[i].state = "failed";
						views[i].note = res.error.slice(0, 80);
						paint();
						stats.gaveUp++;
						setWorking(undefined);
						out.push(makeErrorEvent(res.error));
						return;
					}
					case "nonRetryable": {
						views[i].state = "failed";
						views[i].note = res.error.slice(0, 80);
						paint();
						stats.gaveUp++;
						setWorking(undefined);
						out.push(makeErrorEvent(res.error));
						return;
					}
					case "exhausted": {
						health.markCooling(cand.model, res.error);
						views[i].state = "cooling";
						views[i].attempts = res.attempts;
						views[i].note = res.error.slice(0, 80);
						paint();
						errors.push(`${cand.label}: ${res.error}（试 ${res.attempts} 次 [${res.kind}]）`);
						if (i + 1 < chain.length) {
							stats.failedOver++;
							const prefix = chainId ? `pi-try/${chainId} ` : "";
							presenter.announce("failover", `${prefix}${cand.label} 不可用，切到 ${chain[i + 1].label}`, undefined, ctx);
							setWorking(`pi-try: 已切到 ${chain[i + 1].label}`);
							debug(`failover ${cand.label} -> ${chain[i + 1].label}`);
						}
						continue;
					}
				}
			}

			stats.gaveUp++;
			setWorking(undefined);
			const all = [...errors, ...skipped];
			out.push(makeErrorEvent(all.length > 0 ? all.join("；") : "所有模型均不可用"));
		})().catch((err) => {
			setWorking(undefined);
			out.push(makeErrorEvent(err instanceof Error ? err.message : String(err)));
		});

		return out;
	}

	return { tryCandidate, resilienceStream };
}

export type Executor = ReturnType<typeof createExecutor>;
