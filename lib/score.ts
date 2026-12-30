// ============================================================================
// lib/score.ts —— 虚拟模型候选的动态评分（只属于虚拟模型层）
// 所有评分参数由 config.scoring 驱动，不在代码里写死公式：
//   score = 成功率 * successRateWeight
//         - min(平均首字秒 * ttftWeight, ttftPenaltyCap)
//         - 失败率 * failurePenalty
// 样本不足 minSamples 时按 warmup 策略采样。被动统计，不主动探测。
// ============================================================================

import type { ScoringStrategy } from "./config.js";

export interface ScoreSample {
	ok: boolean;
	ttftMs?: number;
}

export interface ScoreSummary {
	samples: number;
	successes: number;
	successRate: number | null;
	avgTtftMs: number | null;
	score: number | null;
}

export interface ScoringOptions {
	strategy?: ScoringStrategy;
	minSamples?: number;
	window?: number;
	warmup?: "least-samples" | "chain" | "off";
	successRateWeight?: number;
	ttftWeight?: number;
	ttftPenaltyCap?: number;
	failurePenalty?: number;
}

export interface ScoreBoard {
	readonly strategy: ScoringStrategy;
	readonly minSamples: number;
	readonly window: number;
	readonly warmup: "least-samples" | "chain" | "off";
	recordSuccess(key: string, ttftMs?: number): void;
	recordFailure(key: string): void;
	hasEnoughSamples(key: string): boolean;
	score(key: string): number | undefined;
	samples(key: string): ScoreSample[];
	summary(key: string): ScoreSummary;
	reset(): void;
}

export function createScoreBoard(options?: ScoringOptions): ScoreBoard {
	const strategy = options?.strategy ?? "balanced";
	const minSamples = Math.max(1, Math.floor(options?.minSamples ?? 3));
	const windowSize = Math.max(minSamples, Math.floor(options?.window ?? 20));
	const warmup = options?.warmup ?? "least-samples";
	const successRateWeight = Math.max(0, options?.successRateWeight ?? 100);
	const ttftWeight = Math.max(0, options?.ttftWeight ?? 10);
	const ttftPenaltyCap = Math.max(0, options?.ttftPenaltyCap ?? 50);
	const failurePenalty = Math.max(0, options?.failurePenalty ?? 0);

	const history = new Map<string, ScoreSample[]>();

	function push(key: string, sample: ScoreSample): void {
		const list = history.get(key) ?? [];
		list.push(sample);
		if (list.length > windowSize) list.splice(0, list.length - windowSize);
		history.set(key, list);
	}

	function okStats(key: string): { ok: number; total: number; ttft: number[] } {
		const list = history.get(key) ?? [];
		const ttft = list.filter((s) => s.ok && typeof s.ttftMs === "number").map((s) => s.ttftMs as number);
		return { ok: list.filter((s) => s.ok).length, total: list.length, ttft };
	}

	const board: ScoreBoard = {
		strategy,
		minSamples,
		window: windowSize,
		warmup,

		recordSuccess(key, ttftMs) {
			push(key, { ok: true, ttftMs: typeof ttftMs === "number" && ttftMs >= 0 ? ttftMs : undefined });
		},
		recordFailure(key) {
			push(key, { ok: false });
		},
		hasEnoughSamples(key) {
			return (history.get(key)?.length ?? 0) >= minSamples;
		},
		score(key) {
			const { ok, total, ttft } = okStats(key);
			if (total < minSamples) return undefined;
			const successRate = ok / total;
			const failureRate = 1 - successRate;
			// 没有任何成功首字样本（全失败）时按 10s 兜底惩罚，避免负分无限接近 0
			const avgTtftSeconds = (ttft.length > 0 ? ttft.reduce((a, b) => a + b, 0) / ttft.length : 10_000) / 1000;
			const ttftPenalty = Math.min(avgTtftSeconds * ttftWeight, ttftPenaltyCap);
			return successRate * successRateWeight - ttftPenalty - failureRate * failurePenalty;
		},
		samples(key) {
			return [...(history.get(key) ?? [])];
		},
		summary(key) {
			const { ok, total, ttft } = okStats(key);
			if (total === 0) {
				return { samples: 0, successes: 0, successRate: null, avgTtftMs: null, score: null };
			}
			const avg = ttft.length > 0 ? ttft.reduce((a, b) => a + b, 0) / ttft.length : null;
			return {
				samples: total,
				successes: ok,
				successRate: ok / total,
				avgTtftMs: avg,
				score: board.score(key) ?? null,
			};
		},
		reset() {
			history.clear();
		},
	};

	return board;
}
