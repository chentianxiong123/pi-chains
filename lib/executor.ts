import {
	createAssistantMessageEventStream,
	type AssistantMessageEventStream,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { createRetryCore, type TryHooks, type TryResult } from "./retry.js";
import { debug, keyOf, makeErrorEvent } from "./core.js";
import type { ResilienceConfig } from "./config.js";
import type { Health } from "./health.js";
import type { ChainItemView, Presenter } from "./present.js";
import type { ScoreBoard } from "./score.js";

export type { TryResult } from "./retry.js";

// ============================================================================
// lib/executor.ts —— 请求组合层
// 两种模式，共用独立的重试核心（lib/retry.ts）：
//   - 虚拟模型（chainId 存在）：链循环 + 冷却 + 切下一个候选 + 链 widget
//   - 物理模型直选（chainId 不存在）：只对同一模型调用重试核心；不冷却、不切模型
// 重试核心不知道虚拟模型/链/冷却；本层只做组合与呈现。
// ============================================================================

export interface ModelRef {
	provider: string;
	id: string;
}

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

export function createExecutor(deps: {
	config: ResilienceConfig;
	health: Health;
	presenter: Presenter;
	stats: SessionStats;
	scoring: ScoreBoard;
	/** 可选：合并写入全局状态（一次锁写完成成功/失败记录） */
	recordOutcome?: {
		success(model: ModelRef, ttftMs?: number): void;
		failure(model: ModelRef, error: string): void;
	};
}) {
	const { config, health, presenter, stats, scoring, recordOutcome } = deps;
	const retryCore = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
	let lastFailure: string | undefined;

	function buildChain(
		model: ModelRef,
		candidates: ModelRef[],
		produce: (opts?: StreamOptions) => AssistantMessageEventStream,
		fallbackProduce: (m: ModelRef, opts?: StreamOptions) => AssistantMessageEventStream,
		chainMode: boolean,
	): Candidate[] {
		if (!chainMode) {
			// 物理模型直选：只有自己，不组链
			return [{
				key: keyOf(model),
				label: keyOf(model),
				model,
				produce,
			}];
		}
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
		const chainMode = Boolean(chainId);
		const chain = buildChain(model, candidates, produce, fallbackProduce, chainMode);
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

				// 冷却跳过只属于虚拟模型链；第一个（route 选中的）总是试一次，避免全冷却死锁
				if (chainMode && i > 0 && !health.isHealthy(cand.key)) {
					const secs = Math.ceil(health.remainingMs(cand.key) / 1000);
					views[i].state = "cooling";
					paint();
					skipped.push(`${cand.label}: 冷却中(还${secs}s)`);
					debug(`skip ${cand.label}: cooling (${secs}s)`);
					continue;
				}

				const hooks: TryHooks = {
					onAttempt: (attempt, max) => {
						views[i].state = attempt > 1 ? "retrying" : "active";
						views[i].attempts = attempt;
						views[i].max = max;
						if (attempt === 1) views[i].note = undefined;
						paint();
						setWorking(`pi-chains: 正在 ${cand.label}（${attempt}/${max}）`);
					},
					onRetryScheduled: (attempt, max, why, delayMs) => {
						views[i].state = "retrying";
						views[i].attempts = attempt;
						views[i].max = max;
						views[i].note = `${why}，等 ${Math.max(1, Math.round(delayMs / 1000))}s`;
						paint();
						setWorking(`pi-chains: ${cand.label} 重试 ${attempt + 1}/${max}（${why}，等 ${Math.max(1, Math.round(delayMs / 1000))}s）`);
					},
				};

				const res: TryResult = await retryCore.tryModel(cand.produce, options, out, hooks);

				switch (res.status) {
					case "success": {
						views[i].state = "ok";
						views[i].attempts = res.attempts;
						views[i].note = res.attempts > 1 ? `重试 ${res.attempts - 1} 次` : undefined;
						paint();
						if (chainMode && i > 0) stats.switched++;
						if (res.attempts > 1) stats.recovered++;
						if (chainMode) {
							if (recordOutcome?.success) {
								recordOutcome.success(cand.model, res.ttftMs);
							} else {
								health.markSuccess(cand.model);
								scoring.recordSuccess(cand.key, res.ttftMs);
							}
							lastFailure = undefined;
						}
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
						out.push(makeErrorEvent("已由用户取消"));
						return;
					}
					case "committed": {
						views[i].state = "failed";
						views[i].note = res.error.slice(0, 80);
						paint();
						stats.gaveUp++;
						setWorking(undefined);
						if (chainMode) {
							lastFailure = res.error;
							out.push(makeErrorEvent("pi-chains: 虚拟链请求失败（详情见 /pi-chains）"));
						} else {
							out.push(makeErrorEvent(res.error));
						}
						return;
					}
					case "nonRetryable": {
						views[i].state = "failed";
						views[i].note = res.error.slice(0, 80);
						paint();
						stats.gaveUp++;
						setWorking(undefined);
						if (chainMode) {
							lastFailure = res.error;
							out.push(makeErrorEvent("pi-chains: 虚拟链请求失败（详情见 /pi-chains）"));
						} else {
							out.push(makeErrorEvent(res.error));
						}
						return;
					}
					case "exhausted": {
						if (chainMode) {
							if (recordOutcome?.failure) {
								recordOutcome.failure(cand.model, res.error);
							} else {
								health.markCooling(cand.model, res.error);
								scoring.recordFailure(cand.key);
							}
							views[i].state = "cooling";
						} else {
							views[i].state = "failed";
						}
						views[i].attempts = res.attempts;
						views[i].note = res.error.slice(0, 80);
						paint();
						errors.push(`${cand.label}: ${res.error}（试 ${res.attempts} 次 [${res.kind}]）`);
						if (chainMode && i + 1 < chain.length) {
							stats.failedOver++;
							const prefix = chainId ? `pi-chains/${chainId} ` : "";
							presenter.announce("failover", `${prefix}${cand.label} 不可用，切到 ${chain[i + 1].label}`, undefined, ctx);
							setWorking(`pi-chains: 已切到 ${chain[i + 1].label}`);
							debug(`failover ${cand.label} -> ${chain[i + 1].label}`);
						}
						continue;
					}
				}
			}

			stats.gaveUp++;
			setWorking(undefined);
			const all = [...errors, ...skipped];
			const detail = all.length > 0 ? all.join("；") : "所有模型均不可用";
			if (chainMode) {
				lastFailure = detail;
				out.push(makeErrorEvent("pi-chains: 虚拟链请求失败（详情见 /pi-chains）"));
			} else {
				out.push(makeErrorEvent(detail));
			}
		})().catch((err) => {
			setWorking(undefined);
			const detail = err instanceof Error ? err.message : String(err);
			if (chainMode) {
				lastFailure = detail;
				out.push(makeErrorEvent("pi-chains: 虚拟链请求失败（详情见 /pi-chains）"));
			} else {
				out.push(makeErrorEvent(detail));
			}
		});

		return out;
	}

	return {
		resilienceStream,
		getLastFailure: () => lastFailure,
	};
}

export type Executor = ReturnType<typeof createExecutor>;
