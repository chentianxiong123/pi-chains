import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../lib/config.js";

let dir: string;
let seq = 0;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-chains-config-"));
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

function useConfig(content?: unknown): void {
	seq++;
	const file = join(dir, `cfg-${seq}.json`);
	if (content !== undefined) writeFileSync(file, JSON.stringify(content));
	process.env.PI_CHAINS_CONFIG = file;
}

describe("配置：默认值与校验（归一最新）", () => {
	test("默认值：retry.scope=virtual，scoring/degrade 全字段存在", () => {
		useConfig();
		const cfg = loadConfig();
		expect(cfg.showWidget).toBe(false);
		expect(cfg.retry.scope).toBe("virtual");
		expect(cfg.retry.maxAttempts).toBe(3);
		expect(cfg.retry.retryStatus).toEqual([]);
		expect(cfg.retry.fatalKeywords).toEqual([]);
		expect(cfg.ttft.firstTokenTimeoutMs).toBe(20_000);
		expect(cfg.cooling.cooldownMs).toBe(120_000);
		expect(cfg.compaction).toEqual({ enabled: false, models: [], fallbackToChain: true });
		expect(cfg.scoring).toMatchObject({
			strategy: "cache-first",
			enabled: true,
			minSamples: 3,
			window: 20,
			warmup: "least-samples",
			successRateWeight: 100,
			ttftWeight: 10,
			ttftPenaltyCap: 50,
			failurePenalty: 0,
		});
		expect(cfg.degrade).toMatchObject({
			enabled: true,
			persist: true,
			statePath: "~/.pi/pi-chains-state.json",
			windowMs: 600_000,
			minSamples: 3,
			failureRate: 0.5,
			consecutiveFailures: 3,
			cooldownMs: 120_000,
		});
	});

	test("部分覆盖深度合并：只改 scoring.ttftWeight 不丢其他默认", () => {
		useConfig({ retry: { scope: "all", maxAttempts: 5 }, scoring: { ttftWeight: 20 }, degrade: { failureRate: 0.3 } });
		const cfg = loadConfig();
		expect(cfg.retry.scope).toBe("all");
		expect(cfg.retry.maxAttempts).toBe(5);
		expect(cfg.retry.retryStatus).toEqual([]); // 默认保留
		expect(cfg.scoring.ttftWeight).toBe(20);
		expect(cfg.scoring.window).toBe(20);
		expect(cfg.degrade.failureRate).toBe(0.3);
		expect(cfg.degrade.windowMs).toBe(600_000);
	});

	test("非法值回落默认 / 数组过滤", () => {
		useConfig({
			retry: { scope: "bogus", retryStatus: "not-array", fatalKeywords: ["", 3, "quota"] },
			scoring: { warmup: "bogus", ttftWeight: -1, window: 1, minSamples: 10 },
			degrade: { failureRate: 2, minSamples: 0, consecutiveFailures: -3 },
			ttft: { firstTokenTimeoutMs: -5 },
			cooling: { cooldownMs: -1 },
		});
		const cfg = loadConfig();
		expect(cfg.retry.scope).toBe("virtual");
		expect(cfg.retry.retryStatus).toEqual([]);
		expect(cfg.retry.fatalKeywords).toEqual(["quota"]);
		expect(cfg.scoring.warmup).toBe("least-samples");
		expect(cfg.scoring.ttftWeight).toBe(10);
		expect(cfg.scoring.window).toBeGreaterThanOrEqual(cfg.scoring.minSamples);
		expect(cfg.degrade.failureRate).toBe(0.5);
		expect(cfg.degrade.minSamples).toBe(3);
		expect(cfg.degrade.consecutiveFailures).toBe(3);
		expect(cfg.ttft.firstTokenTimeoutMs).toBe(20_000);
		expect(cfg.cooling.cooldownMs).toBe(120_000);
	});

	test("实验性压缩模型配置：覆盖与非法数组过滤", () => {
		useConfig({ compaction: { enabled: true, models: ["fake/m2", "", 3], fallbackToChain: false } });
		const cfg = loadConfig();
		expect(cfg.compaction).toEqual({ enabled: true, models: ["fake/m2"], fallbackToChain: false });
	});

	test("策略预设：fastest/reliable 各自带默认权重，显式字段可覆盖", () => {
		useConfig({ scoring: { strategy: "fastest" } });
		const fast = loadConfig();
		expect(fast.scoring.strategy).toBe("fastest");
		expect(fast.scoring.successRateWeight).toBe(30);
		expect(fast.scoring.ttftWeight).toBe(30);
		expect(fast.scoring.minSamples).toBe(2);

		useConfig({ scoring: { strategy: "reliable", failurePenalty: 123 } });
		const rel = loadConfig();
		expect(rel.scoring.strategy).toBe("reliable");
		expect(rel.scoring.successRateWeight).toBe(150);
		expect(rel.scoring.failurePenalty).toBe(123); // 显式覆盖预设

		useConfig({ scoring: { strategy: "bogus" } });
		const bad = loadConfig();
		expect(bad.scoring.strategy).toBe("cache-first");
	});

	test("损坏 JSON 回落全默认", () => {
		seq++;
		const file = join(dir, `bad-${seq}.json`);
		writeFileSync(file, "{bad json");
		process.env.PI_CHAINS_CONFIG = file;
		const cfg = loadConfig();
		expect(cfg.retry.scope).toBe("virtual");
		expect(cfg.chains).toEqual({});
	});
});
