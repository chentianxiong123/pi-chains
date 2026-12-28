// ============================================================================
// lib/score.ts —— 虚拟模型候选的动态评分（只属于虚拟模型层）
// 被动收集真实请求结果，不主动探测；重试层/物理模型直选不依赖它。
// 评分公式（参考 myapi 健康分）：成功率先行，首字延迟扣分。
//   score = 成功率 * 100 - min(平均首字毫秒 / 100, 50)
// 新候选样本不足 minSamples 时先预热采样（按链顺序），之后按分数选最优先者。
// ============================================================================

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

export interface ScoreBoard {
	readonly minSamples: number;
	readonly window: number;
	recordSuccess(key: string, ttftMs?: number): void;
	recordFailure(key: string): void;
	hasEnoughSamples(key: string): boolean;
	score(key: string): number | undefined;
	samples(key: string): ScoreSample[];
	summary(key: string): ScoreSummary;
	reset(): void;
}

export function createScoreBoard(options?: { minSamples?: number; window?: number }): ScoreBoard {
	const minSamples = Math.max(1, Math.floor(options?.minSamples ?? 3));
	const windowSize = Math.max(minSamples, Math.floor(options?.window ?? 20));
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
		minSamples,
		window: windowSize,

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
			const avgTtft = ttft.length > 0 ? ttft.reduce((a, b) => a + b, 0) / ttft.length : 10_000;
			return successRate * 100 - Math.min(avgTtft / 100, 50);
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
