import { describe, expect, test } from "bun:test";
import { pickRouteModel } from "../lib/chains.js";
import { createHealth } from "../lib/health.js";
import { keyOf } from "../lib/core.js";

const A = { provider: "cpa", id: "a" };
const B = { provider: "cpa", id: "b" };
const C = { provider: "cpa", id: "c" };
const models = [A, B, C];

describe("虚拟链选路 pickRouteModel", () => {
	test("无历史 → 第一个健康候选", () => {
		const h = createHealth(60_000);
		expect(keyOf(pickRouteModel({ reason: "user" }, models, h))).toBe("cpa/a");
	});

	test("粘性：previous 健康 → 继续用 previous（保缓存）", () => {
		const h = createHealth(60_000);
		expect(keyOf(pickRouteModel({ reason: "continuation", previous: { model: B } }, models, h))).toBe("cpa/b");
	});

	test("previous 冷却 → 回到第一个健康候选", () => {
		const h = createHealth(60_000);
		h.markCooling(B);
		expect(keyOf(pickRouteModel({ reason: "continuation", previous: { model: B } }, models, h))).toBe("cpa/a");
	});

	test("主冷却 → 选下一个健康候选", () => {
		const h = createHealth(60_000);
		h.markCooling(A);
		expect(keyOf(pickRouteModel({ reason: "user" }, models, h))).toBe("cpa/b");
	});

	test("retry：从 failed 的下一个健康候选开始", () => {
		const h = createHealth(60_000);
		expect(keyOf(pickRouteModel({ reason: "retry", failed: { model: A } }, models, h))).toBe("cpa/b");
		h.markCooling(B);
		expect(keyOf(pickRouteModel({ reason: "retry", failed: { model: A } }, models, h))).toBe("cpa/c");
	});

	test("retry：failed 是最后一个 → 回绕到第一个健康", () => {
		const h = createHealth(60_000);
		expect(keyOf(pickRouteModel({ reason: "retry", failed: { model: C } }, models, h))).toBe("cpa/a");
	});

	test("全部冷却 → 仍返回第一个（避免死锁）", () => {
		const h = createHealth(60_000);
		h.markCooling(A); h.markCooling(B); h.markCooling(C);
		expect(keyOf(pickRouteModel({ reason: "user" }, models, h))).toBe("cpa/a");
	});

	test("previous 不在链上 → 按第一个健康兜底", () => {
		const h = createHealth(60_000);
		expect(keyOf(pickRouteModel({ reason: "continuation", previous: { model: { provider: "x", id: "y" } } }, models, h))).toBe("cpa/a");
	});
});
