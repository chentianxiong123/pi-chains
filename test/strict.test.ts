/**
 * test/strict.test.ts —— 边界 / 回归测试（全部假流）
 */
import { describe, expect, test } from "bun:test";
import { createRetryCore } from "../lib/retry.js";
import { createExecutor, type ModelRef, type SessionStats } from "../lib/executor.js";
import { createHealth } from "../lib/health.js";
import { DEFAULT_CONFIG, type ResilienceConfig } from "../lib/config.js";
import type { Presenter } from "../lib/present.js";
import { createScoreBoard } from "../lib/score.js";
import { scriptStream, errorEvent, failThenSuccess } from "./fake-stream.js";

function cfg(overrides: Partial<ResilienceConfig> = {}): ResilienceConfig {
	return {
		...DEFAULT_CONFIG,
		retry: { maxAttempts: 3, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } },
		ttft: { firstTokenTimeoutMs: 0 },
		cooling: { cooldownMs: 60_000 },
		...overrides,
	};
}
const noopPresenter: Presenter = {
	attach() {}, setSelection() {}, update() {}, setWorking() {}, announce() {}, dispose() {},
};
function retryCore(config = cfg()) {
	const stats = { attempts: 0, retried: 0 };
	const core = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
	return { config, stats, core };
}
function makeOut() {
	const evs: any[] = [];
	return { evs, push: (e: any) => evs.push(e), end: () => {} } as any;
}
const M1: ModelRef = { provider: "cpa", id: "m1" };
const M2: ModelRef = { provider: "cpa", id: "m2" };

describe("边界：maxAttempts=1（不重试，虚拟链直接冷却切下一个）", () => {
	test("主模型 500 一次即 exhausted → 冷却 → 切备成功", async () => {
		const config = cfg({ retry: { maxAttempts: 1, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } } });
		const stats: SessionStats = { attempts: 0, retried: 0, recovered: 0, failedOver: 0, switched: 0, gaveUp: 0 };
		const health = createHealth(config.cooling.cooldownMs);
		const scoring = createScoreBoard({ minSamples: config.scoring.minSamples, window: config.scoring.window });
		const executor = createExecutor({ config, health, presenter: noopPresenter, stats, scoring });
		let pCalls = 0, fCalls = 0;
		const stream = executor.resilienceStream({
			produce: () => { pCalls++; return scriptStream([errorEvent("HTTP 500")]) as any; },
			model: M1,
			candidates: [M1, M2],
			chainId: "auto",
			fallbackProduce: () => { fCalls++; return scriptStream(failThenSuccess(0, "", "FB")) as any; },
			context: undefined as any, options: undefined, ctx: {},
		});
		const evs: any[] = [];
		for await (const e of stream) evs.push(e);
		expect(evs.some((e) => e.type === "text_delta" && e.delta === "FB")).toBe(true);
		expect(pCalls).toBe(1);
		expect(fCalls).toBe(1);
		expect(stats.retried).toBe(0);
		expect(stats.failedOver).toBe(1);
		expect(health.isHealthy("cpa/m1")).toBe(false);
	});
});

describe("边界：状态码逐次复位（不串 attempt）", () => {
	test("第 1 次 500 → 重试；第 2 次无状态码 unknown → 不重试（不应沿用旧 500）", async () => {
		const { core, stats } = retryCore();
		let call = 0;
		const res = await core.tryModel(
			(opts) => {
				call++;
				if (call === 1) {
					opts?.onResponse?.({ status: 500, headers: {} } as any, {} as any);
					return scriptStream([errorEvent("opaque failure")]) as any;
				}
				return scriptStream([errorEvent("opaque failure")]) as any;
			},
			undefined, makeOut(),
		);
		expect(res.status).toBe("nonRetryable");
		expect((res as any).kind).toBe("unknown");
		expect(stats.attempts).toBe(2);
	});
});

describe("边界：nonRetryable 立即失败", () => {
	test("主模型 400 → nonRetryable，只试 1 次", async () => {
		const { core, stats } = retryCore();
		const res = await core.tryModel(
			(opts) => {
				opts?.onResponse?.({ status: 400, headers: {} } as any, {} as any);
				return scriptStream([errorEvent("bad request")]) as any;
			},
			undefined, makeOut(),
		);
		expect(res.status).toBe("nonRetryable");
		expect((res as any).kind).toBe("client");
		expect(stats.retried).toBe(0);
		expect(stats.attempts).toBe(1);
	});
});

describe("边界：退避等待中用户 abort", () => {
	test("abort 打断 sleep，立即返回 aborted", async () => {
		const config = cfg({ retry: { maxAttempts: 3, backoff: { baseDelayMs: 5000, maxDelayMs: 5000, multiplier: 1, jitter: 0 } } });
		const { core, stats } = retryCore(config);
		const ctrl = new AbortController();
		setTimeout(() => ctrl.abort(), 20);
		const t0 = Date.now();
		const res = await core.tryModel(
			() => scriptStream([errorEvent("HTTP 500")]) as any,
			{ signal: ctrl.signal }, makeOut(),
		);
		expect(res.status).toBe("aborted");
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(stats.attempts).toBe(1);
	});
});

describe("边界：maxAttempts=0/负数按 1 次处理（不死循环）", () => {
	test("maxAttempts=0 → 首次失败即 exhausted", async () => {
		const config = cfg({ retry: { maxAttempts: 0, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } } });
		const { core } = retryCore(config);
		const res = await core.tryModel(
			() => scriptStream([errorEvent("HTTP 500")]) as any,
			undefined, makeOut(),
		);
		expect(res.status).toBe("exhausted");
		expect((res as any).attempts).toBe(1);
	});
});
