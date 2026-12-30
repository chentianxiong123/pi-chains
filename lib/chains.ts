import { keyOf } from "./core.js";
import type { Health } from "./health.js";
import type { ScoreBoard } from "./score.js";

// ============================================================================
// lib/chains.ts —— 虚拟模型选路（只属于虚拟模型层）
// 1. 能力硬过滤：当前请求需要图片 → 候选必须声明支持 image；无候选则明确报错。
//    thinking 档位不硬过滤：pi 官方会把虚拟模型的 thinkingLevel clamp 到物理模型能力（不误杀非 reasoning 模型）
// 2. 重试（built-in reason=retry）优先排除 failed 模型
// 3. 健康：跳过冷却中的候选（全冷却则仍从可用池里选，避免死锁）
// 4. 策略预设（scoring.strategy）：
//    cache-first: previous 健康就粘住保缓存，否则动态评分
//    fastest/balanced/reliable: 不粘缓存，按可配权重动态评分
//    chain: 严格链顺序（仅冷却/能力跳过）
//    动态评分：样本不足按 warmup 采样；样本够了按公式选分数最高者
// ============================================================================

export interface RouteModel {
	provider: string;
	id: string;
	input?: string[];
	reasoning?: boolean;
}

export interface RouteLike {
	reason?: string;
	previous?: { model: { provider: string; id: string } };
	failed?: { model: { provider: string; id: string } };
	thinkingLevel?: string;
	messages?: readonly any[];
}

export function requestNeedsImage(request: RouteLike): boolean {
	for (const m of request.messages ?? []) {
		const content = (m as any)?.content;
		if (!Array.isArray(content)) continue;
		if (content.some((c: any) => c?.type === "image" || c?.type === "image_url")) return true;
	}
	return false;
}

export function modelSupportsRequest(model: RouteModel, request: RouteLike): boolean {
	if (requestNeedsImage(request)) {
		if (!Array.isArray(model.input) || !model.input.includes("image")) return false;
	}
	return true;
}

export function pickRouteModel<T extends RouteModel>(
	request: RouteLike,
	models: T[],
	health: Health,
	scoring?: ScoreBoard,
): T {
	if (models.length === 0) throw new Error("pi-chains: 链上没有可用模型");

	const capable = models.filter((m) => modelSupportsRequest(m, request));
	if (capable.length === 0) {
		const need = requestNeedsImage(request) ? "图片" : "当前请求";
		throw new Error(`pi-chains: 链内没有支持${need}的候选`);
	}

	// 重试：尽量避开刚失败的候选（若还有其它候选）
	let pool = capable;
	if (request.reason === "retry" && request.failed?.model) {
		const failedKey = keyOf(request.failed.model);
		const without = capable.filter((m) => keyOf(m) !== failedKey);
		if (without.length > 0) pool = without;
	}

	const healthy = pool.filter((m) => health.isHealthy(keyOf(m)));
	const candidates = healthy.length > 0 ? healthy : pool;

	if (scoring) {
		if (scoring.strategy === "chain") return candidates[0];

		// cache-first：上一成功模型健康且仍在候选池 → 粘住（保 prompt cache）
		if (scoring.strategy === "cache-first" && request.previous?.model) {
			const prevKey = keyOf(request.previous.model);
			const prev = candidates.find((m) => keyOf(m) === prevKey);
			if (prev && health.isHealthy(prevKey)) return prev;
		}

		// 预热策略可配：least-samples / chain / off
		const insufficient = candidates.filter((m) => !scoring.hasEnoughSamples(keyOf(m)));
		if (scoring.warmup !== "off" && insufficient.length > 0) {
			if (scoring.warmup === "least-samples") {
				let best = insufficient[0];
				let bestCount = scoring.samples(keyOf(best)).length;
				for (let i = 1; i < insufficient.length; i++) {
					const count = scoring.samples(keyOf(insufficient[i])).length;
					if (count < bestCount) {
						best = insufficient[i];
						bestCount = count;
					}
				}
				return best;
			}
			return insufficient[0]; // chain
		}
		// 动态评分：样本够了，选分数最高者；同分保持链顺序；无分数候选不参与（warmup=off 时）
		let best: T | undefined;
		let bestScore = -Infinity;
		for (const m of candidates) {
			const s = scoring.score(keyOf(m));
			if (s === undefined) continue;
			if (s > bestScore) {
				best = m;
				bestScore = s;
			}
		}
		return best ?? candidates[0];
	}

	return candidates[0];
}
