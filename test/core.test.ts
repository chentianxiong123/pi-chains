import { describe, expect, test } from "bun:test";
import { computeDelay, isContentEvent, keyOf, makeErrorEvent, parseModelRef, sleep } from "../lib/core.js";
import { DEFAULT_CONFIG } from "../lib/config.js";
import { startEvent, textDelta } from "./fake-stream.js";

describe("core 纯工具", () => {
	const retry = { ...DEFAULT_CONFIG.retry, backoff: { ...DEFAULT_CONFIG.retry.backoff, jitter: 0 } };

	test("computeDelay 指数退避 + cap + 边界", () => {
		expect(computeDelay(retry, 1)).toBe(retry.backoff.baseDelayMs);
		expect(computeDelay(retry, 2)).toBe(retry.backoff.baseDelayMs * retry.backoff.multiplier);
		expect(computeDelay(retry, 0)).toBe(retry.backoff.baseDelayMs);
		expect(computeDelay(retry, 999)).toBe(retry.backoff.maxDelayMs);
		const m0 = { ...retry, backoff: { ...retry.backoff, multiplier: 0 } };
		expect(computeDelay(m0, 5)).toBe(retry.backoff.baseDelayMs);
	});

	test("parseModelRef 只按第一个 / 切，model id 可含 /", () => {
		expect(parseModelRef("cpa/sensenova-6.9-flash")).toEqual({ provider: "cpa", id: "sensenova-6.9-flash" });
		expect(parseModelRef("cpa/opencodezen/deepseek-v4.1-flash-free")).toEqual({ provider: "cpa", id: "opencodezen/deepseek-v4.1-flash-free" });
		expect(parseModelRef("bad")).toBeUndefined();
		expect(parseModelRef("/x")).toBeUndefined();
		expect(parseModelRef("x/")).toBeUndefined();
	});

	test("isContentEvent 只认真实 delta", () => {
		expect(isContentEvent(startEvent())).toBe(false);
		expect(isContentEvent(textDelta(""))).toBe(false);
		expect(isContentEvent(textDelta("hi"))).toBe(true);
	});

	test("makeErrorEvent 必带 usage（防 footer 崩）", () => {
		const ev: any = makeErrorEvent("boom");
		expect(ev.type).toBe("error");
		expect(ev.error.usage.input).toBe(0);
		expect(ev.error.errorMessage).toBe("boom");
	});

	test("keyOf 拼接", () => {
		expect(keyOf({ provider: "cpa", id: "m1" })).toBe("cpa/m1");
	});

	test("sleep 支持 abort", async () => {
		const ctrl = new AbortController();
		ctrl.abort();
		const t0 = Date.now();
		await sleep(5000, ctrl.signal);
		expect(Date.now() - t0).toBeLessThan(500);
	});
});
