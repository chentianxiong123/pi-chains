import { keyOf } from "./core.js";
import type { Health } from "./health.js";

// ============================================================================
// lib/chains.ts —— 虚拟模型的选路决策（纯逻辑，可单测）
// 粘性：上一成功模型健康 → 继续用（保 prompt cache）
// 重试：从失败模型的下一个健康候选开始
// 其余：链上第一个健康候选；全冷却则用第一个（避免死锁）
// ============================================================================

export interface RouteLike {
	reason?: string;
	previous?: { model: { provider: string; id: string } };
	failed?: { model: { provider: string; id: string } };
}

export function pickRouteModel<T extends { provider: string; id: string }>(
	request: RouteLike,
	models: T[],
	health: Health,
): T {
	const keys = models.map((m) => keyOf(m));
	let start = 0;

	if (request.reason === "retry" && request.failed?.model) {
		const fi = keys.indexOf(keyOf(request.failed.model));
		if (fi >= 0) start = fi + 1;
	} else if (request.previous?.model) {
		const pi = keys.indexOf(keyOf(request.previous.model));
		if (pi >= 0 && health.isHealthy(keys[pi])) return models[pi];
	}

	for (let n = 0; n < models.length; n++) {
		const idx = (start + n) % models.length;
		if (health.isHealthy(keys[idx])) return models[idx];
	}
	return models[start % models.length];
}
