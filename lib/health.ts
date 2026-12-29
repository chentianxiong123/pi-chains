import { keyOf } from "./core.js";

// ============================================================================
// lib/health.ts —— 模型健康：单一 cooling 时间戳表
// 没有三态熔断器、没有探测槽。一个模型只有 healthy / cooling 两态。
// ============================================================================

export interface CoolingEntry {
	until: number;
	reason?: string;
}

export interface Health {
	isHealthy(key: string): boolean;
	remainingMs(key: string): number;
	getCooling(key: string): CoolingEntry | undefined;
	markCooling(model: { provider: string; id: string } | undefined, reason?: string): void;
	markSuccess(model: { provider: string; id: string } | undefined): void;
	reset(key?: string): void;
	activeEntries(): [string, CoolingEntry][];
}

export function createHealth(cooldownMs: number) {
	const cooling = new Map<string, CoolingEntry>();

	function entryOf(key: string): CoolingEntry | undefined {
		const e = cooling.get(key);
		if (!e) return undefined;
		if (Date.now() >= e.until) {
			cooling.delete(key);
			return undefined;
		}
		return e;
	}

	return {
		coolingMap: cooling,
		isHealthy(key: string): boolean {
			return !entryOf(key);
		},
		remainingMs(key: string): number {
			const e = entryOf(key);
			return e ? Math.max(0, e.until - Date.now()) : 0;
		},
		getCooling(key: string): CoolingEntry | undefined {
			return entryOf(key);
		},
		markCooling(model: { provider: string; id: string } | undefined, reason?: string): void {
			if (!model) return;
			if (cooldownMs <= 0) return;
			cooling.set(keyOf(model), { until: Date.now() + cooldownMs, reason });
		},
		markSuccess(model: { provider: string; id: string } | undefined): void {
			if (!model) return;
			cooling.delete(keyOf(model));
		},
		reset(key?: string): void {
			if (key) cooling.delete(key);
			else cooling.clear();
		},
		/** 当前仍在冷却的条目（过期自动清掉） */
		activeEntries(): [string, CoolingEntry][] {
			const out: [string, CoolingEntry][] = [];
			for (const key of Array.from(cooling.keys())) {
				const e = entryOf(key);
				if (e) out.push([key, e]);
			}
			return out;
		},
	};
}
