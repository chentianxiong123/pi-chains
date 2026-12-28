import { describe, expect, test } from "bun:test";
import { createHealth } from "../lib/health.js";

describe("health：单一 cooling 时间表", () => {
	test("初始健康", () => {
		const h = createHealth(60_000);
		expect(h.isHealthy("cpa/m1")).toBe(true);
		expect(h.remainingMs("cpa/m1")).toBe(0);
		expect(h.activeEntries()).toEqual([]);
	});

	test("markCooling 后不健康，有剩余时间", () => {
		const h = createHealth(60_000);
		h.markCooling({ provider: "cpa", id: "m1" }, "HTTP 500");
		expect(h.isHealthy("cpa/m1")).toBe(false);
		expect(h.remainingMs("cpa/m1")).toBeGreaterThan(0);
		expect(h.getCooling("cpa/m1")?.reason).toBe("HTTP 500");
	});

	test("冷却到期自动恢复", async () => {
		const h = createHealth(20);
		h.markCooling({ provider: "cpa", id: "m1" });
		expect(h.isHealthy("cpa/m1")).toBe(false);
		await new Promise((r) => setTimeout(r, 35));
		expect(h.isHealthy("cpa/m1")).toBe(true);
		expect(h.remainingMs("cpa/m1")).toBe(0);
	});

	test("markSuccess 提前清除冷却", () => {
		const h = createHealth(60_000);
		h.markCooling({ provider: "cpa", id: "m1" });
		h.markSuccess({ provider: "cpa", id: "m1" });
		expect(h.isHealthy("cpa/m1")).toBe(true);
	});

	test("reset 单个 / 全部", () => {
		const h = createHealth(60_000);
		h.markCooling({ provider: "cpa", id: "m1" });
		h.markCooling({ provider: "cpa", id: "m2" });
		h.reset("cpa/m1");
		expect(h.isHealthy("cpa/m1")).toBe(true);
		expect(h.isHealthy("cpa/m2")).toBe(false);
		h.reset();
		expect(h.isHealthy("cpa/m2")).toBe(true);
	});

	test("cooldownMs=0 不冷却", () => {
		const h = createHealth(0);
		h.markCooling({ provider: "cpa", id: "m1" });
		expect(h.isHealthy("cpa/m1")).toBe(true);
	});
});
