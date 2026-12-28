import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// ============================================================================
// lib/config.ts —— 配置层
// 职责：定义配置结构 + 默认值 + 从 ~/.pi/pi-resilience.json 加载（deep merge）。
// 纯配置，无任何运行时状态。其他层只读 config。
// ============================================================================

export interface ResilienceConfig {
	enabled: boolean;
	showStatus: boolean;
	retry: {
		enabled: boolean;
		maxAttempts: number;
		backoff: { baseDelayMs: number; maxDelayMs: number; multiplier: number; jitter: number };
		respectRetryAfter: boolean;
		retryOnOverflow: boolean;
	};
	ttft: {
		enabled: boolean;
		firstTokenTimeoutMs: number;
		retryOnEmpty: boolean;
	};
	breaker: {
		enabled: boolean;
		failureThreshold: number;
		resetTimeoutMs: number;
		cooldownMs: number;
	};
	/** 主模型 */
	primary: { provider: string; model: string };
	/** 单一备用模型（两模型降级兜底） */
	fallback: { provider: string; model: string; maxAttempts: number };
}

export const DEFAULT_CONFIG: ResilienceConfig = {
	enabled: true,
	showStatus: true,
	retry: {
		enabled: true,
		maxAttempts: 10,
		backoff: { baseDelayMs: 3000, maxDelayMs: 60000, multiplier: 2, jitter: 0.1 },
		respectRetryAfter: true,
		retryOnOverflow: true,
	},
	ttft: {
		enabled: true,
		firstTokenTimeoutMs: 20_000,
		retryOnEmpty: true,
	},
	breaker: {
		enabled: true,
		failureThreshold: 3,
		resetTimeoutMs: 120_000,
		cooldownMs: 60_000,
	},
	primary: { provider: "cpa", model: "sensenova-6.8-flash-lite" },
	fallback: { provider: "cpa", model: "glm-5.3-flash", maxAttempts: 8 },
};

const CONFIG_PATH = process.env.PI_RESILIENCE_CONFIG ?? join(homedir(), ".pi", "pi-resilience.json");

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
		if (existsSync(CONFIG_PATH)) raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
	} catch {
		// 损坏则用默认
	}
	return deep(structuredClone(DEFAULT_CONFIG), raw);
}
