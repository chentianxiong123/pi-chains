/**
 * test/scenarios.test.ts —— 用合成数据模拟实际使用场景，验证动态评分策略与可配置性
 * 全部是假数据，不调用真实模型。
 */
import { describe, expect, test } from "bun:test";
import { pickRouteModel } from "../lib/chains.js";
import { createHealth } from "../lib/health.js";
import { createScoreBoard } from "../lib/score.js";
import { keyOf } from "../lib/core.js";

type M = { provider: string; id: string; input?: string[]; reasoning?: boolean };
const mk = (id: string, input = ["text"], reasoning = false): M => ({ provider: "cpa", id, input, reasoning });
const F = mk("fast"), S = mk("slow"), L = mk("flaky"), V = mk("vision", ["text", "image"]);

function feed(board: ReturnType<typeof createScoreBoard>, key: string, ttfts: number[], failures = 0) {
	for (const t of ttfts) board.recordSuccess(key, t);
	for (let i = 0; i < failures; i++) board.recordFailure(key);
}

describe("实践场景：动态评分选路", () => {
	test("场景1：稳定快模型 vs 稳定慢模型 → 选快模型", () => {
		const board = createScoreBoard({ minSamples: 3, window: 20 });
		const health = createHealth(60_000);
		feed(board, "cpa/fast", [400, 450, 380, 420]);
		feed(board, "cpa/slow", [2400, 2600, 2500, 2700]);
		expect(keyOf(pickRouteModel({ reason: "user" }, [S, F], health, board))).toBe("cpa/fast");
	});

	test("场景2：快的但偶尔失败 vs 慢但稳定 → 默认权重选稳定；把成功率权重设0后可改成选快", () => {
		const health = createHealth(60_000);
		const flaky = createScoreBoard({ minSamples: 3, window: 20 });
		feed(flaky, "cpa/flaky", [300, 320, 310, 290, 300, 310, 300], 3); // 7成功3失败
		feed(flaky, "cpa/slow", [900, 950, 920, 910, 930, 940, 900]);
		// flaky: 0.7*100 - 3 = 67；slow: 100 - 9 = 91
		expect(keyOf(pickRouteModel({ reason: "user" }, [L, S], health, flaky))).toBe("cpa/slow");

		// 纯速度模式：成功率权重 0、失败额外惩罚 0 → 300ms 胜 900ms
		const speedOnly = createScoreBoard({ minSamples: 3, window: 20, successRateWeight: 0, failurePenalty: 0 });
		feed(speedOnly, "cpa/flaky", [300, 320, 310, 290, 300, 310, 300], 3);
		feed(speedOnly, "cpa/slow", [900, 950, 920, 910, 930, 940, 900]);
		expect(keyOf(pickRouteModel({ reason: "user" }, [L, S], health, speedOnly))).toBe("cpa/flaky");
	});

	test("场景3：可配置失败惩罚 — 加大 failurePenalty 后更保守", () => {
		const health = createHealth(60_000);
		const board = createScoreBoard({ minSamples: 3, window: 20, failurePenalty: 200 });
		feed(board, "cpa/flaky", [300, 300, 300, 300], 1); // 成功率0.75 => 75 - 3 - 0.25*200=22
		feed(board, "cpa/slow", [1000, 1000, 1000, 1000]); // 100 -10 =90
		expect(keyOf(pickRouteModel({ reason: "user" }, [L, S], health, board))).toBe("cpa/slow");
	});

	test("场景4：冷启动 least-samples 均匀采样 → 全部预热后按最快选择", () => {
		const board = createScoreBoard({ minSamples: 2, window: 20, warmup: "least-samples" });
		const health = createHealth(60_000);
		const models = [mk("a"), mk("b"), mk("c")];
		const ttfts: Record<string, number> = { "cpa/a": 1000, "cpa/b": 300, "cpa/c": 600 };
		const seq: string[] = [];
		for (let i = 0; i < 6; i++) {
			const picked = pickRouteModel({ reason: "user" }, models, health, board);
			seq.push(keyOf(picked));
			board.recordSuccess(keyOf(picked), ttfts[keyOf(picked)]);
		}
		expect(seq).toEqual(["cpa/a", "cpa/b", "cpa/c", "cpa/a", "cpa/b", "cpa/c"]);
		// 各 2 个样本后：a=90, b=97, c=94 → b
		expect(keyOf(pickRouteModel({ reason: "user" }, models, health, board))).toBe("cpa/b");
	});

	test("场景5：冷启动 chain 预热 → 先把首选采满再轮到下一个", () => {
		const board = createScoreBoard({ minSamples: 2, window: 20, warmup: "chain" });
		const health = createHealth(60_000);
		const models = [mk("a"), mk("b")];
		const seq: string[] = [];
		for (let i = 0; i < 4; i++) {
			const picked = pickRouteModel({ reason: "user" }, models, health, board);
			seq.push(keyOf(picked));
			board.recordSuccess(keyOf(picked), 500);
		}
		expect(seq).toEqual(["cpa/a", "cpa/a", "cpa/b", "cpa/b"]);
	});

	test("场景6：warmup=off 不探索冷候选（已有分数者一直赢）", () => {
		const board = createScoreBoard({ minSamples: 1, window: 20, warmup: "off" });
		const health = createHealth(60_000);
		const models = [mk("a"), mk("b")];
		const seq: string[] = [];
		for (let i = 0; i < 3; i++) {
			const picked = pickRouteModel({ reason: "user" }, models, health, board);
			seq.push(keyOf(picked));
			board.recordSuccess(keyOf(picked), 500);
		}
		expect(seq).toEqual(["cpa/a", "cpa/a", "cpa/a"]);
		expect(board.summary("cpa/b").samples).toBe(0);
	});

	test("场景7：旧数据被滑动窗口冲掉 → 模型变快后能重新当选", () => {
		const board = createScoreBoard({ minSamples: 3, window: 10 });
		const health = createHealth(60_000);
		const models = [mk("a"), mk("b")];
		feed(board, "cpa/a", [5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000, 5000]);
		feed(board, "cpa/b", [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000]);
		expect(keyOf(pickRouteModel({ reason: "user" }, models, health, board))).toBe("cpa/b");
		// a 恢复成 100ms，连续 10 次把旧慢样本挤出窗口
		feed(board, "cpa/a", Array(10).fill(100));
		expect(keyOf(pickRouteModel({ reason: "user" }, models, health, board))).toBe("cpa/a");
	});

	test("场景8：冷却中的快模型被跳过，即使评分最高", () => {
		const board = createScoreBoard({ minSamples: 3, window: 20 });
		const health = createHealth(60_000);
		feed(board, "cpa/fast", [100, 100, 100]);
		feed(board, "cpa/slow", [800, 800, 800]);
		health.markCooling(F, "HTTP 500");
		expect(keyOf(pickRouteModel({ reason: "user" }, [F, S], health, board))).toBe("cpa/slow");
	});

	test("场景9：带图请求强制走 vision 候选（即使更慢）", () => {
		const board = createScoreBoard({ minSamples: 3, window: 20 });
		const health = createHealth(60_000);
		feed(board, "cpa/fast", [100, 100, 100]);
		feed(board, "cpa/vision", [2000, 2000, 2000]);
		const req = { reason: "user", messages: [{ role: "user", content: [{ type: "image" }] }] };
		expect(keyOf(pickRouteModel(req, [F, V], health, board))).toBe("cpa/vision");
	});

	test("场景10：真实序列模拟 — 动态评分比静态链顺序平均首字更快", () => {
		const health = createHealth(60_000);
		const models = [mk("a"), mk("b")];
		// a：波动大、均值高；b：稳定 700ms
		const aSeq = [200, 3000, 2500, 400, 2800, 2600, 300, 2900, 2400, 500];
		const bTtft = 700;
		const N = 40;

		// 静态链顺序：永远选 a
		let staticSum = 0;
		for (let i = 0; i < N; i++) staticSum += aSeq[i % aSeq.length];
		const staticAvg = staticSum / N;

		// 动态评分：minSamples=2，预热后按分数选择
		const board = createScoreBoard({ minSamples: 2, window: 8 });
		let scoreSum = 0;
		const chosen: string[] = [];
		for (let i = 0; i < N; i++) {
			const picked = pickRouteModel({ reason: "user" }, models, health, board);
			const key = keyOf(picked);
			chosen.push(key);
			const ttft = key === "cpa/a" ? aSeq[i % aSeq.length] : bTtft;
			scoreSum += ttft;
			board.recordSuccess(key, ttft);
		}
		const scoreAvg = scoreSum / N;
		expect(scoreAvg).toBeLessThan(staticAvg);
		// 预热之后应主要选择稳定的 b
		expect(chosen.slice(4).filter((k) => k === "cpa/b").length).toBeGreaterThan(20);
	});
});
