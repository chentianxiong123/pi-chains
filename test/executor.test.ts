/**
 * test/executor.test.ts —— 重试层（独立）+ 虚拟模型链组合（全部假流，无 pi、无网络）
 */
import { describe, expect, test } from "bun:test";
import { createRetryCore } from "../lib/retry.js";
import { createExecutor, type ModelRef, type SessionStats } from "../lib/executor.js";
import { createHealth } from "../lib/health.js";
import { DEFAULT_CONFIG, type ResilienceConfig } from "../lib/config.js";
import type { Presenter } from "../lib/present.js";
import { createScoreBoard } from "../lib/score.js";
import {
	scriptStream,
	failThenSuccess,
	errorEvent,
	doneEvent,
	textDelta,
	timedStream,
	hangingStream,
} from "./fake-stream.js";

function fastConfig(overrides: Partial<ResilienceConfig> = {}): ResilienceConfig {
	return {
		...DEFAULT_CONFIG,
		retry: { maxAttempts: 3, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } },
		ttft: { firstTokenTimeoutMs: 0 },
		cooling: { cooldownMs: 60_000 },
		...overrides,
	};
}
function retryStats() {
	return { attempts: 0, retried: 0 };
}
function fullStats(): SessionStats {
	return { attempts: 0, retried: 0, recovered: 0, failedOver: 0, switched: 0, gaveUp: 0 };
}
function fakePresenter(): Presenter & { events: any[] } {
	const events: any[] = [];
	return {
		events,
		attach() {},
		setSelection() {},
		update(_ctx: any, data: any) { events.push(["update", data]); },
		setWorking(_ctx: any, msg?: string) { events.push(["working", msg]); },
		announce(kind: any, label: any, attempts?: any) { events.push(["announce", kind, label, attempts]); },
		dispose() {},
	} as any;
}
function setupChain(config = fastConfig()) {
	const stats = fullStats();
	const health = createHealth(config.cooling.cooldownMs);
	const presenter = fakePresenter();
	const scoring = createScoreBoard({ minSamples: config.scoring.minSamples, window: config.scoring.window });
	const executor = createExecutor({ config, health, presenter, stats, scoring });
	return { config, stats, health, presenter, scoring, executor };
}
function makeOut() {
	const evs: any[] = [];
	return { evs, push: (e: any) => evs.push(e), end: () => {} } as any;
}
const M1: ModelRef = { provider: "cpa", id: "m1" };
const M2: ModelRef = { provider: "cpa", id: "m2" };

describe("重试层（独立）：单模型内重试 + 看门狗", () => {
	test("失败 2 次后成功 → retried=2，文本放行", async () => {
		const config = fastConfig({ retry: { maxAttempts: 5, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } } });
		const stats = retryStats();
		const core = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
		const out = makeOut();
		let call = 0;
		const res = await core.tryModel(
			() => {
				call++;
				return scriptStream(call <= 2 ? [errorEvent("HTTP 500")] : failThenSuccess(0, "HTTP 500", "PONG")) as any;
			},
			undefined, out,
		);
		expect(res.status).toBe("success");
		expect(stats.retried).toBe(2);
		expect(stats.attempts).toBe(3);
		expect(out.evs.some((e) => e.type === "text_delta" && e.delta === "PONG")).toBe(true);
	});

	test("重试耗尽 → exhausted", async () => {
		const config = fastConfig();
		const stats = retryStats();
		const core = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
		const res = await core.tryModel(
			() => scriptStream([errorEvent("HTTP 500")]) as any,
			undefined, makeOut(),
		);
		expect(res.status).toBe("exhausted");
		expect(stats.attempts).toBe(3);
		expect(stats.retried).toBe(2);
	});

	test("非可重试（401）→ 立即 nonRetryable，不重试", async () => {
		const config = fastConfig({ retry: { maxAttempts: 5, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } } });
		const stats = retryStats();
		const core = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
		const res = await core.tryModel(
			() => scriptStream([errorEvent("Invalid API key")]) as any,
			undefined, makeOut(),
		);
		expect(res.status).toBe("nonRetryable");
		expect((res as any).kind).toBe("auth");
		expect(stats.attempts).toBe(1);
		expect(stats.retried).toBe(0);
	});

	test("空响应（done 无内容）→ 重试直到耗尽", async () => {
		const config = fastConfig();
		const stats = retryStats();
		const core = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
		const res = await core.tryModel(
			() => scriptStream([doneEvent()]) as any,
			undefined, makeOut(),
		);
		expect(res.status).toBe("exhausted");
		expect((res as any).error).toBe("空响应");
		expect(stats.attempts).toBe(3);
	});

	test("首字看门狗：卡死不吐字 → abort 并重试", async () => {
		const config = fastConfig({ ttft: { firstTokenTimeoutMs: 10 } });
		const stats = retryStats();
		const core = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
		let call = 0;
		const res = await core.tryModel(
			(opts) => {
				call++;
				return (call === 1 ? hangingStream(opts?.signal) : scriptStream(failThenSuccess(0, "", "OK"))) as any;
			},
			undefined, makeOut(),
		);
		expect(res.status).toBe("success");
		expect(stats.attempts).toBe(2);
		expect((res as any).attempts).toBe(2);
	});

	test("回归：首字到达后停表，正常长流不被看门狗砍（>ttft 时长）", async () => {
		const config = fastConfig({ ttft: { firstTokenTimeoutMs: 10 }, retry: { maxAttempts: 1, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } } });
		const core = createRetryCore({ retry: config.retry, ttft: config.ttft });
		const out = makeOut();
		const res = await core.tryModel(
			(opts) => timedStream([
				{ event: textDelta("A") },
				{ delayMs: 40, event: doneEvent() },
			], opts?.signal) as any,
			undefined, out,
		);
		expect(res.status).toBe("success");
		expect(out.evs.some((e) => e.type === "text_delta" && e.delta === "A")).toBe(true);
	});

	test("已产出内容后出错 → committed，不重试", async () => {
		const config = fastConfig({ retry: { maxAttempts: 5, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } } });
		const stats = retryStats();
		const core = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
		const res = await core.tryModel(
			() => scriptStream([textDelta("PART"), errorEvent("HTTP 500")]) as any,
			undefined, makeOut(),
		);
		expect(res.status).toBe("committed");
		expect(stats.attempts).toBe(1);
		expect(stats.retried).toBe(0);
	});

	test("用户 abort → aborted，不重试", async () => {
		const config = fastConfig();
		const stats = retryStats();
		const core = createRetryCore({ retry: config.retry, ttft: config.ttft, stats });
		const ctrl = new AbortController();
		ctrl.abort();
		const res = await core.tryModel(
			() => scriptStream([errorEvent("HTTP 500")]) as any,
			{ signal: ctrl.signal }, makeOut(),
		);
		expect(res.status).toBe("aborted");
		expect(stats.attempts).toBe(1);
		expect(stats.retried).toBe(0);
	});
});

describe("虚拟模型链组合：重试耗尽 → 冷却 → 切下一个", () => {
	test("主模型 500×3 耗尽 → 冷却 → 切备，后备从第 1 次开始成功", async () => {
		const { executor, stats, health, presenter } = setupChain();
		let primaryCalls = 0;
		let fallbackCalls = 0;
		const stream = executor.resilienceStream({
			produce: () => { primaryCalls++; return scriptStream([errorEvent("HTTP 500")]) as any; },
			model: M1,
			candidates: [M1, M2],
			chainId: "auto",
			fallbackProduce: () => { fallbackCalls++; return scriptStream(failThenSuccess(0, "", "FB_OK")) as any; },
			context: undefined as any, options: undefined, ctx: {},
		});
		const evs: any[] = [];
		for await (const e of stream) evs.push(e);
		expect(evs.some((e) => e.type === "text_delta" && e.delta === "FB_OK")).toBe(true);
		expect(primaryCalls).toBe(3);
		expect(fallbackCalls).toBe(1);
		expect(stats.failedOver).toBe(1);
		expect(stats.switched).toBe(1);
		expect(health.isHealthy("cpa/m1")).toBe(false);
		expect(presenter.events.some((e) => e[0] === "announce" && e[1] === "failover")).toBe(true);
	});

	test("链下游已在冷却 → 跳过并保留原因", async () => {
		const { executor, health } = setupChain();
		health.markCooling(M2, "cooled");
		let fallbackCalls = 0;
		const stream = executor.resilienceStream({
			produce: () => scriptStream([errorEvent("HTTP 500")]) as any,
			model: M1,
			candidates: [M1, M2],
			chainId: "auto",
			fallbackProduce: () => { fallbackCalls++; return scriptStream(failThenSuccess(0, "", "NEVER")) as any; },
			context: undefined as any, options: undefined, ctx: {},
		});
		const evs: any[] = [];
		for await (const e of stream) evs.push(e);
		const err = evs.find((e) => e.type === "error");
		expect(err).toBeTruthy();
		expect(err.error.errorMessage).toContain("虚拟链请求失败");
		const detail = executor.getLastFailure() ?? "";
		expect(detail).toContain("冷却中");
		expect(detail).toContain("cpa/m2");
		expect(fallbackCalls).toBe(0);
	});

	test("全部耗尽 → 聚合错误含模型名、次数、分类", async () => {
		const { executor } = setupChain();
		const stream = executor.resilienceStream({
			produce: () => scriptStream([errorEvent("HTTP 503")]) as any,
			model: M1,
			candidates: [M1],
			chainId: "auto",
			fallbackProduce: () => scriptStream([doneEvent()]) as any,
			context: undefined as any, options: undefined, ctx: {},
		});
		const evs: any[] = [];
		for await (const e of stream) evs.push(e);
		const err = evs.find((e) => e.type === "error");
		expect(err.error.errorMessage).toContain("虚拟链请求失败");
		const msg = executor.getLastFailure() ?? "";
		expect(msg).toContain("cpa/m1");
		expect(msg).toContain("503");
		expect(msg).toContain("试 3 次");
		expect(msg).toContain("[server]");
	});

	test("全冷却时第一个仍试一轮，后备冷却跳过", async () => {
		const { executor, health } = setupChain();
		health.markCooling(M1, "HTTP 500");
		health.markCooling(M2, "HTTP 500");
		let primaryCalls = 0;
		const stream = executor.resilienceStream({
			produce: () => { primaryCalls++; return scriptStream([errorEvent("HTTP 500")]) as any; },
			model: M1,
			candidates: [M1, M2],
			chainId: "auto",
			fallbackProduce: () => scriptStream(failThenSuccess(0, "", "NEVER")) as any,
			context: undefined as any, options: undefined, ctx: {},
		});
		const evs: any[] = [];
		for await (const e of stream) evs.push(e);
		expect(primaryCalls).toBe(3);
		expect(evs.find((e) => e.type === "error").error.errorMessage).toContain("虚拟链请求失败");
		expect(executor.getLastFailure()).toContain("cpa/m2: 冷却中");
	});
});

describe("物理模型直选（与虚拟模型解耦）：只重试，不冷却、不切模型", () => {
	test("没有 chainId → 只对同一模型重试 3 次，不调用 fallback、不记 cooling", async () => {
		const { executor, stats, health } = setupChain();
		let primaryCalls = 0;
		let fallbackCalls = 0;
		const stream = executor.resilienceStream({
			produce: () => { primaryCalls++; return scriptStream([errorEvent("HTTP 500")]) as any; },
			model: M1,
			candidates: [M1, M2],
			chainId: undefined,
			fallbackProduce: () => { fallbackCalls++; return scriptStream(failThenSuccess(0, "", "NEVER")) as any; },
			context: undefined as any, options: undefined, ctx: {},
		});
		const evs: any[] = [];
		for await (const e of stream) evs.push(e);
		expect(primaryCalls).toBe(3);
		expect(fallbackCalls).toBe(0);
		expect(stats.failedOver).toBe(0);
		expect(stats.switched).toBe(0);
		expect(health.isHealthy("cpa/m1")).toBe(true);
		expect(evs.find((e) => e.type === "error")).toBeTruthy();
	});

	test("物理模型直选：500×1 后重试成功", async () => {
		const { executor, stats, health } = setupChain();
		let call = 0;
		const stream = executor.resilienceStream({
			produce: () => {
				call++;
				return scriptStream(call === 1 ? [errorEvent("HTTP 500")] : failThenSuccess(0, "", "OK")) as any;
			},
			model: M1,
			candidates: [M1],
			chainId: undefined,
			fallbackProduce: () => scriptStream([errorEvent("NO")]) as any,
			context: undefined as any, options: undefined, ctx: {},
		});
		const evs: any[] = [];
		for await (const e of stream) evs.push(e);
		expect(evs.some((e) => e.type === "text_delta" && e.delta === "OK")).toBe(true);
		expect(stats.attempts).toBe(2);
		expect(stats.retried).toBe(1);
		expect(stats.recovered).toBe(1);
		expect(health.isHealthy("cpa/m1")).toBe(true);
	});

	test("虚拟链成功/失败会记入动态评分", async () => {
		const { executor, scoring } = setupChain();
		const stream = executor.resilienceStream({
			produce: () => scriptStream(failThenSuccess(0, "", "OK")) as any,
			model: M1,
			candidates: [M1],
			chainId: "auto",
			fallbackProduce: () => scriptStream([errorEvent("NO")]) as any,
			context: undefined as any, options: undefined, ctx: {},
		});
		const evs: any[] = [];
		for await (const e of stream) evs.push(e);
		expect(scoring.summary("cpa/m1").samples).toBe(1);
		expect(scoring.summary("cpa/m1").successes).toBe(1);
	});
});
