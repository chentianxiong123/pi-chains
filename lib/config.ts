import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// ============================================================================
// lib/config.ts —— 配置层
// 职责：配置结构 + 默认值 + 从 ~/.pi/pi-chains.json 加载（deep merge）。
// 纯配置，无运行时状态。
// ============================================================================

export interface ResilienceConfig {
	enabled: boolean;
	showStatus: boolean;
	/** 命名回退链：链 id -> ["provider/model", ...]；每条链注册成虚拟模型 pi-chains/<id> */
	chains: Record<string, string[]>;
	retry: {
		maxAttempts: number;
		backoff: { baseDelayMs: number; maxDelayMs: number; multiplier: number; jitter: number };
	};
	ttft: {
		/** 首字超时毫秒；0 关闭 */
		firstTokenTimeoutMs: number;
	};
	cooling: {
		/** 模型失败后冷却毫秒 */
		cooldownMs: number;
	};
	/** 虚拟模型链动态评分（只影响虚拟模型 route 选谁；物理模型直选不用） */
	scoring: {
		enabled: boolean;
		/** 候选样本达到这个数才参与按分数排序；不足时按链顺序预热采样 */
		minSamples: number;
		/** 滑动窗口样本数 */
		window: number;
	};
}

export const DEFAULT_CONFIG: ResilienceConfig = {
	enabled: true,
	showStatus: true,
	chains: {},
	retry: {
		maxAttempts: 3,
		backoff: { baseDelayMs: 3000, maxDelayMs: 60000, multiplier: 2, jitter: 0.1 },
	},
	ttft: {
		firstTokenTimeoutMs: 20_000,
	},
	cooling: {
		cooldownMs: 120_000,
	},
	scoring: {
		enabled: true,
		minSamples: 3,
		window: 20,
	},
};

function configPath(): string {
	return process.env.PI_CHAINS_CONFIG ?? join(homedir(), ".pi", "pi-chains.json");
}

function deep<T>(base: T, patch: unknown): T {
	if (patch === undefined || patch === null) return base;
	if (Array.isArray(base) || typeof base !== "object" || typeof patch !== "object") {
		return (patch as T) ?? base;
	}
	const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
	for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
		if (v === undefined) continue;
		out[k] = deep((base as Record<string, unknown>)[k], v);
	}
	return out as T;
}

export function loadConfig(): ResilienceConfig {
	let raw: unknown;
	try {
		if (existsSync(configPath())) raw = JSON.parse(readFileSync(configPath(), "utf8"));
	} catch {
		// 损坏则用默认
	}
	const cfg = deep(structuredClone(DEFAULT_CONFIG), raw);
	// 防御：字段类型不对就回落默认值
	if (!Number.isFinite(cfg.retry.maxAttempts) || cfg.retry.maxAttempts < 1) cfg.retry.maxAttempts = DEFAULT_CONFIG.retry.maxAttempts;
	if (!Number.isFinite(cfg.ttft.firstTokenTimeoutMs) || cfg.ttft.firstTokenTimeoutMs < 0) cfg.ttft.firstTokenTimeoutMs = DEFAULT_CONFIG.ttft.firstTokenTimeoutMs;
	if (!Number.isFinite(cfg.cooling.cooldownMs) || cfg.cooling.cooldownMs < 0) cfg.cooling.cooldownMs = DEFAULT_CONFIG.cooling.cooldownMs;
	if (!cfg.chains || typeof cfg.chains !== "object" || Array.isArray(cfg.chains)) cfg.chains = {};
	if (!Number.isFinite(cfg.scoring.minSamples) || cfg.scoring.minSamples < 1) cfg.scoring.minSamples = DEFAULT_CONFIG.scoring.minSamples;
	if (!Number.isFinite(cfg.scoring.window) || cfg.scoring.window < cfg.scoring.minSamples) cfg.scoring.window = DEFAULT_CONFIG.scoring.window;
	return cfg;
}
