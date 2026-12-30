import { describe, expect, test } from "bun:test";
import { pickRouteModel } from "../lib/chains.js";
import { createHealth } from "../lib/health.js";
import { createScoreBoard } from "../lib/score.js";
import { keyOf } from "../lib/core.js";

const A = { provider: "cpa", id: "a", input: ["text"], reasoning: false };
const B = { provider: "cpa", id: "b", input: ["text", "image"], reasoning: true };
const C = { provider: "cpa", id: "c", input: ["text"], reasoning: false };
const models = [A, B, C];

function setup(minSamples = 2) {
	const health = createHealth(60_000);
	const scoring = createScoreBoard({ minSamples, window: 20 });
	return { health, scoring };
}

describe("虚拟模型选路：动态评分 + 能力硬过滤", () => {
	test("冷启动：按链顺序预热采样（不看 previous 粘性）", () => {
		const { health, scoring } = setup();
		expect(keyOf(pickRouteModel({ reason: "user" }, models, health, scoring))).toBe("cpa/a");
		expect(keyOf(pickRouteModel({ reason: "continuation", previous: { model: C } }, models, health, scoring))).toBe("cpa/a");
	});

	test("样本够了 → 选平均首字最快的健康候选", () => {
		const { health, scoring } = setup(2);
		// A 慢、B 快、C 中速，各 2 个样本
		scoring.recordSuccess("cpa/a", 3000);
		scoring.recordSuccess("cpa/a", 3000);
		scoring.recordSuccess("cpa/b", 300);
		scoring.recordSuccess("cpa/b", 300);
		scoring.recordSuccess("cpa/c", 1200);
		scoring.recordSuccess("cpa/c", 1200);
		expect(keyOf(pickRouteModel({ reason: "user" }, models, health, scoring))).toBe("cpa/b");
	});

	test("失败多的候选分数低，不被优先选", () => {
		const { health, scoring } = setup(2);
		scoring.recordSuccess("cpa/a", 300);
		scoring.recordFailure("cpa/a"); // 成功率 50%
		scoring.recordSuccess("cpa/b", 800);
		scoring.recordSuccess("cpa/b", 800);
		scoring.recordSuccess("cpa/c", 500);
		scoring.recordSuccess("cpa/c", 500);
		// a: 50*100 - min(300/100)=3 => 47; c: 100 - 5 = 95; b: 100-8=92
		expect(keyOf(pickRouteModel({ reason: "user" }, models, health, scoring))).toBe("cpa/c");
	});

	test("冷却中的候选被跳过；全冷却仍返回候选避免死锁", () => {
		const { health, scoring } = setup(2);
		for (const k of ["cpa/a", "cpa/b", "cpa/c"]) {
			scoring.recordSuccess(k, 500);
			scoring.recordSuccess(k, 500);
		}
		health.markCooling(B);
		expect(keyOf(pickRouteModel({ reason: "user" }, models, health, scoring))).not.toBe("cpa/b");
		health.markCooling(A);
		health.markCooling(C);
		const picked = pickRouteModel({ reason: "user" }, models, health, scoring);
		expect(keyOf(picked)).toMatch(/^cpa\//);
	});

	test("retry：排除 failed 模型，从其它候选中选", () => {
		const { health, scoring } = setup();
		const picked = pickRouteModel({ reason: "retry", failed: { model: A } }, models, health, scoring);
		expect(keyOf(picked)).toBe("cpa/b");
	});

	test("能力硬过滤：带图片请求只选支持 image 的候选", () => {
		const { health, scoring } = setup(2);
		// 即使 A 分数最高，带图请求也不能选 A
		scoring.recordSuccess("cpa/a", 100);
		scoring.recordSuccess("cpa/a", 100);
		scoring.recordSuccess("cpa/b", 500);
		scoring.recordSuccess("cpa/b", 500);
		scoring.recordSuccess("cpa/c", 100);
		scoring.recordSuccess("cpa/c", 100);
		const req = { reason: "user", messages: [{ role: "user", content: [{ type: "image", data: "x" }] }] };
		expect(keyOf(pickRouteModel(req, models, health, scoring))).toBe("cpa/b");
	});

	test("thinking 非 off 不硬过滤（pi 会把档位 clamp 到物理模型能力）", () => {
		const { health, scoring } = setup(2);
		const picked = pickRouteModel({ reason: "user", thinkingLevel: "high" }, models, health, scoring);
		expect(keyOf(picked)).toBe("cpa/a"); // 非 reasoning 的 A 仍可被选中
	});

	test("没有任何候选支持图片 → 明确报错（不静默降级）", () => {
		const { health, scoring } = setup(2);
		expect(() => pickRouteModel({ reason: "user", messages: [{ role: "user", content: [{ type: "image" }] }] }, [A, C], health, scoring)).toThrow(/没有支持/);
	});

	test("scoring 未传（关闭）→ 按链顺序取第一个健康候选", () => {
		const { health, scoring } = setup(2);
		health.markCooling(A);
		expect(keyOf(pickRouteModel({ reason: "user" }, models, health))).toBe("cpa/b");
		void scoring;
	});
});
describe("算法策略预设（scoring.strategy）", () => {
	const pair = [A, B];

	test("cache-first：previous 健康就粘住，即使其它模型分数更高", () => {
		const health = createHealth(60_000);
		const scoring = createScoreBoard({ strategy: "cache-first", minSamples: 2, window: 10 });
		scoring.recordSuccess("cpa/a", 300);
		scoring.recordSuccess("cpa/a", 300);
		scoring.recordSuccess("cpa/b", 3000);
		scoring.recordSuccess("cpa/b", 3000);
		expect(keyOf(pickRouteModel({ reason: "continuation", previous: { model: B } }, pair, health, scoring))).toBe("cpa/b");
		health.markCooling(B);
		expect(keyOf(pickRouteModel({ reason: "continuation", previous: { model: B } }, pair, health, scoring))).toBe("cpa/a");
	});

	test("balanced/fastest：不粘 previous，按分数选（B慢于A时选A）", () => {
		for (const strategy of ["balanced", "fastest"] as const) {
			const health = createHealth(60_000);
			const scoring = createScoreBoard({ strategy, minSamples: 2, window: 10 });
			scoring.recordSuccess("cpa/a", 300);
			scoring.recordSuccess("cpa/a", 300);
			scoring.recordSuccess("cpa/b", 3000);
			scoring.recordSuccess("cpa/b", 3000);
			expect(keyOf(pickRouteModel({ reason: "continuation", previous: { model: B } }, pair, health, scoring))).toBe("cpa/a");
		}
	});

	test("chain：严格按链顺序（不评分、不粘 previous，只跳过冷却/能力不符）", () => {
		const health = createHealth(60_000);
		const scoring = createScoreBoard({ strategy: "chain", minSamples: 2, window: 10 });
		scoring.recordSuccess("cpa/a", 5000);
		scoring.recordSuccess("cpa/a", 5000);
		scoring.recordSuccess("cpa/b", 100);
		scoring.recordSuccess("cpa/b", 100);
		expect(keyOf(pickRouteModel({ reason: "continuation", previous: { model: B } }, pair, health, scoring))).toBe("cpa/a");
		health.markCooling(A);
		expect(keyOf(pickRouteModel({ reason: "user" }, pair, health, scoring))).toBe("cpa/b");
	});
});
