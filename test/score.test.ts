import { describe, expect, test } from "bun:test";
import { createScoreBoard } from "../lib/score.js";

describe("虚拟模型动态评分 ScoreBoard", () => {
	test("样本不足 minSamples → 无分数、hasEnoughSamples=false", () => {
		const s = createScoreBoard({ minSamples: 3, window: 10 });
		s.recordSuccess("a", 500);
		s.recordSuccess("a", 700);
		expect(s.hasEnoughSamples("a")).toBe(false);
		expect(s.score("a")).toBeUndefined();
		expect(s.summary("a").samples).toBe(2);
	});

	test("达到 minSamples → 分数 = 成功率*100 - min(avgTTFT/100,50)", () => {
		const s = createScoreBoard({ minSamples: 3, window: 10 });
		s.recordSuccess("a", 1000);
		s.recordSuccess("a", 2000);
		s.recordSuccess("a", 3000);
		expect(s.hasEnoughSamples("a")).toBe(true);
		// 100 - min(2000/100=20, 50) = 80
		expect(s.score("a")).toBeCloseTo(80, 5);
		expect(s.summary("a")).toMatchObject({ samples: 3, successes: 3, avgTtftMs: 2000 });
	});

	test("失败样本拉低成功率；快模型优于慢模型", () => {
		const s = createScoreBoard({ minSamples: 3, window: 10 });
		for (const t of [100, 100, 100]) s.recordSuccess("fast", t);
		for (const t of [2000, 2000, 2000]) s.recordSuccess("slow", t);
		s.recordSuccess("flaky", 100);
		s.recordSuccess("flaky", 100);
		s.recordFailure("flaky");
		expect(s.score("fast")!).toBeGreaterThan(s.score("slow")!);
		expect(s.score("fast")!).toBeGreaterThan(s.score("flaky")!);
	});

	test("滑动窗口只保留最近 window 条", () => {
		const s = createScoreBoard({ minSamples: 2, window: 3 });
		s.recordSuccess("a", 5000);
		s.recordSuccess("a", 5000);
		s.recordSuccess("a", 5000);
		s.recordSuccess("a", 100);
		s.recordSuccess("a", 100);
		s.recordSuccess("a", 100);
		expect(s.samples("a").length).toBe(3);
		expect(s.summary("a").avgTtftMs).toBe(100);
	});

	test("全失败：成功率0，平均首字按 10s 兜底，分数 -50", () => {
		const s = createScoreBoard({ minSamples: 2, window: 10 });
		s.recordFailure("bad");
		s.recordFailure("bad");
		expect(s.score("bad")).toBeCloseTo(-50, 5);
	});

	test("reset 清空", () => {
		const s = createScoreBoard({ minSamples: 1, window: 10 });
		s.recordSuccess("a", 500);
		expect(s.score("a")).toBeDefined();
		s.reset();
		expect(s.summary("a").samples).toBe(0);
		expect(s.score("a")).toBeUndefined();
	});
});
describe("评分公式参数可配置", () => {
	test("自定义 ttftWeight / cap / failurePenalty / successRateWeight", () => {
		const s = createScoreBoard({ minSamples: 2, window: 10, successRateWeight: 50, ttftWeight: 20, ttftPenaltyCap: 80, failurePenalty: 40 });
		s.recordSuccess("a", 1000);
		s.recordFailure("a");
		// 成功率0.5*50=25；均首字1s*20=20；失败率0.5*40=20 → -15
		expect(s.score("a")).toBeCloseTo(-15, 5);
	});

	test("warmup 属性透出", () => {
		expect(createScoreBoard({ warmup: "chain" }).warmup).toBe("chain");
		expect(createScoreBoard({}).warmup).toBe("least-samples");
	});
});
