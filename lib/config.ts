import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// ============================================================================
// lib/config.ts —— 配置层
// 职责：配置结构 + 默认值 + 从 ~/.pi/pi-chains.json 加载（deep merge）。
// 纯配置，无运行时状态。
// ============================================================================

export type ScoringStrategy = "cache-first" | "fastest" | "balanced" | "reliable" | "chain";

type ScoringWeights = Pick<
	ResilienceConfig["scoring"],
	"enabled" | "minSamples" | "window" | "warmup" | "successRateWeight" | "ttftWeight" | "ttftPenaltyCap" | "failurePenalty"
>;

/** 开箱即用的评分/选路策略预设（scoring.strategy 选择；显式配置的字段可覆盖预设值） */
export const SCORING_STRATEGIES: Record<ScoringStrategy, { label: string; description: string; scoring: ScoringWeights }> = {
	"cache-first": {
		label: "缓存优先",
		description: "previous 上一成功模型健康就粘住（保 prompt cache）；不可用/重试失败才走动态评分选最快",
		scoring: { enabled: true, minSamples: 3, window: 20, warmup: "least-samples", successRateWeight: 100, ttftWeight: 10, ttftPenaltyCap: 50, failurePenalty: 0 },
	},
	fastest: {
		label: "纯速度",
		description: "不粘缓存，动态评分重首字速度（TTFT 权重高、上限大），失败有惩罚",
		scoring: { enabled: true, minSamples: 2, window: 15, warmup: "least-samples", successRateWeight: 30, ttftWeight: 30, ttftPenaltyCap: 100, failurePenalty: 30 },
	},
	balanced: {
		label: "均衡",
		description: "不粘缓存，成功率+首字速度均衡动态评分",
		scoring: { enabled: true, minSamples: 3, window: 20, warmup: "least-samples", successRateWeight: 100, ttftWeight: 10, ttftPenaltyCap: 50, failurePenalty: 0 },
	},
	reliable: {
		label: "稳定优先",
		description: "不粘缓存，重成功率/失败惩罚、轻速度，样本门槛更高更保守",
		scoring: { enabled: true, minSamples: 5, window: 30, warmup: "least-samples", successRateWeight: 150, ttftWeight: 5, ttftPenaltyCap: 30, failurePenalty: 100 },
	},
	chain: {
		label: "严格链顺序",
		description: "完全按用户配置的链顺序（仅跳过冷却/能力不符候选），不做动态评分",
		scoring: { enabled: true, minSamples: 3, window: 20, warmup: "off", successRateWeight: 100, ttftWeight: 10, ttftPenaltyCap: 50, failurePenalty: 0 },
	},
};

export interface ResilienceConfig {
	enabled: boolean;
	showStatus: boolean;
	/** 是否显示常驻链 widget（底部面板会占高度；默认 false 只留一行 status，详情看 /pi-chains） */
	showWidget: boolean;
	/** 命名回退链：链 id -> ["provider/model", ...]；每条链注册成虚拟模型 pi-chains/<id> */
	chains: Record<string, string[]>;
	retry: {
		/**
		 * 插件请求层重试/拦截范围：
		 *   virtual: 只选中虚拟模型 pi-chains/<chain> 时挂请求钩子；物理模型完全原生（pi 内置 retry）
		 *   all:     物理模型也走插件重试（此时建议关 pi 内置 retry 避免双重）
		 */
		scope: "virtual" | "all";
		maxAttempts: number;
		backoff: { baseDelayMs: number; maxDelayMs: number; multiplier: number; jitter: number };
		/** 额外可重试 HTTP 状态码（并集到内置 408/429/5xx） */
		retryStatus: number[];
		/** 额外致命 HTTP 状态码（最高优先级，覆盖内置可重试判断） */
		fatalStatus: number[];
		/** 额外可重试文本关键词 */
		retryKeywords: string[];
		/** 额外致命文本关键词（优先级高于可重试关键词/内置文本判断） */
		fatalKeywords: string[];
	};
	ttft: {
		/** 首字超时毫秒；0 关闭 */
		firstTokenTimeoutMs: number;
	};
	cooling: {
		/** 模型失败后冷却毫秒 */
		cooldownMs: number;
	};
	/** 全局模型降级/冷却（跨虚拟链、跨 pi 进程共享状态文件；物理模型直选不用） */
	degrade: {
		enabled: boolean;
		/** 是否落共享状态文件（true=跨进程全局；false=仅当前进程内存） */
		persist: boolean;
		/** 共享状态文件路径；空字符串用默认 ~/.pi/pi-chains-state.json；PI_CHAINS_STATE 可覆盖 */
		statePath: string;
		/** 时间窗毫秒（“这段时间”内的样本参与降级判断） */
		windowMs: number;
		/** 时间窗内至少多少个样本才判断降级 */
		minSamples: number;
		/** 失败率阈值 0..1 */
		failureRate: number;
		/** 连续失败阈值 */
		consecutiveFailures: number;
		/** 降级/冷却时长毫秒 */
		cooldownMs: number;
	};
	/** 实验性：专用压缩模型（仅 route(request.reason==="direct") 尝试；物理模型直选不用） */
	compaction: {
		enabled: boolean;
		/** 专用压缩候选 ["provider/model", ...]；空=不启用 */
		models: string[];
		/** 压缩候选不可用/不满足能力时是否回落普通虚拟链（默认 true） */
		fallbackToChain: boolean;
	};
	/** 虚拟模型链动态评分（只影响虚拟模型 route 选谁；物理模型直选不用；所有参数可配） */
	scoring: {
		/** 选路/评分策略预设：cache-first | fastest | balanced | reliable | chain */
		strategy: ScoringStrategy;
		enabled: boolean;
		/** 候选样本达到这个数才参与按分数排序；不足时按预热策略采样 */
		minSamples: number;
		/** 滑动窗口样本数 */
		window: number;
		/**
		 * 样本不足 minSamples 时的预热策略：
		 *   least-samples: 优先样本最少的候选（均匀采样，推荐）
		 *   chain:         按链顺序给第一个样本不足的候选补样本
		 *   off:           不预热；只从已有分数的候选中选，分数不足不被选
		 */
		warmup: "least-samples" | "chain" | "off";
		/** 成功率满分权重 */
		successRateWeight: number;
		/** 平均首字延迟每 1 秒扣多少分 */
		ttftWeight: number;
		/** 首字延迟最多扣多少分（封顶） */
		ttftPenaltyCap: number;
		/** 失败率（0..1）额外扣分（满分 100% 失败率时扣多少） */
		failurePenalty: number;
	};
}

export const DEFAULT_CONFIG: ResilienceConfig = {
	enabled: true,
	showStatus: true,
	showWidget: false,
	chains: {},
	retry: {
		scope: "virtual",
		maxAttempts: 3,
		backoff: { baseDelayMs: 3000, maxDelayMs: 60000, multiplier: 2, jitter: 0.1 },
		retryStatus: [],
		fatalStatus: [],
		retryKeywords: [],
		fatalKeywords: [],
	},
	ttft: {
		firstTokenTimeoutMs: 20_000,
	},
	cooling: {
		cooldownMs: 120_000,
	},
	compaction: {
		enabled: false,
		models: [],
		fallbackToChain: true,
	},
	degrade: {
		enabled: true,
		persist: true,
		statePath: "~/.pi/pi-chains-state.json",
		windowMs: 600_000,
		minSamples: 3,
		failureRate: 0.5,
		consecutiveFailures: 3,
		cooldownMs: 120_000,
	},
	scoring: {
		strategy: "cache-first",
		enabled: true,
		minSamples: 3,
		window: 20,
		warmup: "least-samples",
		successRateWeight: 100,
		ttftWeight: 10,
		ttftPenaltyCap: 50,
		failurePenalty: 0,
	},
};

function configPath(): string {
	return process.env.PI_CHAINS_CONFIG ?? join(homedir(), ".pi", "pi-chains.json");
}

export function configFilePath(): string {
	return configPath();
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
	// 先解析 strategy，应用对应预设作为 scoring 基线；用户显式字段再覆盖预设
	const rawObj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, any> : undefined;
	const rawStrategy = rawObj?.scoring?.strategy;
	const strategy: ScoringStrategy =
		typeof rawStrategy === "string" && rawStrategy in SCORING_STRATEGIES
			? (rawStrategy as ScoringStrategy)
			: DEFAULT_CONFIG.scoring.strategy;
	const presetBase = deep(structuredClone(DEFAULT_CONFIG), {
		scoring: { ...SCORING_STRATEGIES[strategy].scoring, strategy },
	});
	const cfg = deep(presetBase, raw);
	// 防御：字段类型不对就回落默认值
	if (!Number.isFinite(cfg.retry.maxAttempts) || cfg.retry.maxAttempts < 1) cfg.retry.maxAttempts = DEFAULT_CONFIG.retry.maxAttempts;
	if (!Number.isFinite(cfg.ttft.firstTokenTimeoutMs) || cfg.ttft.firstTokenTimeoutMs < 0) cfg.ttft.firstTokenTimeoutMs = DEFAULT_CONFIG.ttft.firstTokenTimeoutMs;
	if (!Number.isFinite(cfg.cooling.cooldownMs) || cfg.cooling.cooldownMs < 0) cfg.cooling.cooldownMs = DEFAULT_CONFIG.cooling.cooldownMs;
	if (cfg.retry.scope !== "virtual" && cfg.retry.scope !== "all") cfg.retry.scope = DEFAULT_CONFIG.retry.scope;
	if (!Array.isArray(cfg.retry.retryStatus)) cfg.retry.retryStatus = [];
	if (!Array.isArray(cfg.retry.fatalStatus)) cfg.retry.fatalStatus = [];
	if (!Array.isArray(cfg.retry.retryKeywords)) cfg.retry.retryKeywords = [];
	if (!Array.isArray(cfg.retry.fatalKeywords)) cfg.retry.fatalKeywords = [];
	cfg.retry.retryStatus = cfg.retry.retryStatus.filter((n) => Number.isFinite(n));
	cfg.retry.fatalStatus = cfg.retry.fatalStatus.filter((n) => Number.isFinite(n));
	cfg.retry.retryKeywords = cfg.retry.retryKeywords.filter((k) => typeof k === "string" && k.length > 0);
	cfg.retry.fatalKeywords = cfg.retry.fatalKeywords.filter((k) => typeof k === "string" && k.length > 0);
	if (!cfg.chains || typeof cfg.chains !== "object" || Array.isArray(cfg.chains)) cfg.chains = {};
	if (!Number.isFinite(cfg.scoring.minSamples) || cfg.scoring.minSamples < 1) cfg.scoring.minSamples = DEFAULT_CONFIG.scoring.minSamples;
	if (!Number.isFinite(cfg.scoring.window) || cfg.scoring.window < cfg.scoring.minSamples) cfg.scoring.window = DEFAULT_CONFIG.scoring.window;
	if (!(cfg.scoring.strategy in SCORING_STRATEGIES)) cfg.scoring.strategy = DEFAULT_CONFIG.scoring.strategy;
	if (!["least-samples", "chain", "off"].includes(cfg.scoring.warmup)) cfg.scoring.warmup = DEFAULT_CONFIG.scoring.warmup;
	if (!Number.isFinite(cfg.degrade.windowMs) || cfg.degrade.windowMs < 0) cfg.degrade.windowMs = DEFAULT_CONFIG.degrade.windowMs;
	if (!Number.isFinite(cfg.degrade.minSamples) || cfg.degrade.minSamples < 1) cfg.degrade.minSamples = DEFAULT_CONFIG.degrade.minSamples;
	if (!Number.isFinite(cfg.degrade.failureRate) || cfg.degrade.failureRate < 0 || cfg.degrade.failureRate > 1) cfg.degrade.failureRate = DEFAULT_CONFIG.degrade.failureRate;
	if (!Number.isFinite(cfg.degrade.consecutiveFailures) || cfg.degrade.consecutiveFailures < 1) cfg.degrade.consecutiveFailures = DEFAULT_CONFIG.degrade.consecutiveFailures;
	if (!Number.isFinite(cfg.degrade.cooldownMs) || cfg.degrade.cooldownMs < 0) cfg.degrade.cooldownMs = DEFAULT_CONFIG.degrade.cooldownMs;
	if (typeof cfg.degrade.statePath !== "string") cfg.degrade.statePath = DEFAULT_CONFIG.degrade.statePath;
	if (!Array.isArray(cfg.compaction.models)) cfg.compaction.models = [];
	cfg.compaction.models = cfg.compaction.models.filter((m) => typeof m === "string" && m.trim().length > 0);
	if (typeof cfg.compaction.fallbackToChain !== "boolean") cfg.compaction.fallbackToChain = DEFAULT_CONFIG.compaction.fallbackToChain;
	for (const key of ["successRateWeight", "ttftWeight", "ttftPenaltyCap", "failurePenalty"] as const) {
		if (!Number.isFinite(cfg.scoring[key]) || cfg.scoring[key] < 0) cfg.scoring[key] = DEFAULT_CONFIG.scoring[key];
	}
	return cfg;
}
