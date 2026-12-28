/**
 * test/core.test.ts —— 纯函数单测（无 pi、无网络、毫秒级）
 * 覆盖 computeDelay / ttftTimeoutFor / keyOf。
 */
import { describe, expect, test } from "bun:test";
import { computeDelay, ttftTimeoutFor, keyOf } from "../lib/core.js";
import { DEFAULT_CONFIG } from "../lib/config.js";

describe("computeDelay", () => {
	const retry = DEFAULT_CONFIG.retry;
	const base = { ...retry, backoff: { ...retry.backoff, jitter: 0 } };

	test("指数退避：attempt1=base, attempt2=base*multiplier", () => {
		expect(computeDelay(base, 1, 0)).toBe(base.backoff.baseDelayMs);
		expect(computeDelay(base, 2, 0)).toBe(base.backoff.baseDelayMs * base.backoff.multiplier);
	});

	test("respectRetryAfter：retry-after 生效", () => {
		expect(computeDelay({ ...base, respectRetryAfter: true }, 1, 5000)).toBe(5000);
	});

	test("不 respectRetryAfter：忽略 retry-after，走退避", () => {
		expect(computeDelay({ ...base, respectRetryAfter: false }, 1, 5000)).toBe(base.backoff.baseDelayMs);
	});

	test("cap：不超过 maxDelayMs", () => {
		const small = { ...base, backoff: { ...base.backoff, maxDelayMs: 10000 } };
		expect(computeDelay(small, 10, 0)).toBe(10000);
	});
});

describe("ttftTimeoutFor", () => {
	const ttft = DEFAULT_CONFIG.ttft;

	test("默认超时", () => {
		expect(ttftTimeoutFor(ttft)).toBe(ttft.firstTokenTimeoutMs);
	});
});

describe("keyOf", () => {
	test("拼接 provider/model", () => {
		expect(keyOf({ provider: "cpa", id: "m1" })).toBe("cpa/m1");
	});
});
