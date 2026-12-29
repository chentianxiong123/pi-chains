import { describe, expect, test } from "bun:test";
import { classifyFailure } from "../lib/classify.js";

describe("失败分类（简化版）", () => {
	test("状态码优先：400/401/404/429/500/503", () => {
		expect(classifyFailure("anything", 400)).toEqual({ kind: "client", retryable: false });
		expect(classifyFailure("anything", 401)).toEqual({ kind: "auth", retryable: false });
		expect(classifyFailure("anything", 404)).toEqual({ kind: "client", retryable: false });
		expect(classifyFailure("anything", 429)).toEqual({ kind: "rate-limit", retryable: true });
		expect(classifyFailure("anything", 500)).toEqual({ kind: "server", retryable: true });
		expect(classifyFailure("anything", 503)).toEqual({ kind: "server", retryable: true });
		expect(classifyFailure("anything", 408)).toEqual({ kind: "timeout", retryable: true });
	});

	test("数字状态码权威：message 撒谎不影响", () => {
		expect(classifyFailure("timeout", 401)).toEqual({ kind: "auth", retryable: false });
		expect(classifyFailure("invalid api key", 429)).toEqual({ kind: "rate-limit", retryable: true });
	});

	test("body type 可识别限额 / 鉴权 / overloaded / timeout", () => {
		expect(classifyFailure('{"error":{"type":"insufficient_quota"}}').retryable).toBe(true);
		expect(classifyFailure('{"error":{"type":"authentication_error"}}')).toEqual({ kind: "auth", retryable: false });
		expect(classifyFailure('{"error":{"type":"overloaded_error"}}')).toEqual({ kind: "server", retryable: true });
		expect(classifyFailure('{"error":{"type":"timeout"}}')).toEqual({ kind: "timeout", retryable: true });
	});

	test("网络错误可重试", () => {
		expect(classifyFailure("connect ECONNREFUSED 127.0.0.1:443")).toEqual({ kind: "network", retryable: true });
		expect(classifyFailure("fetch failed")).toEqual({ kind: "network", retryable: true });
		expect(classifyFailure("socket hang up")).toEqual({ kind: "network", retryable: true });
	});

	test("文本兜底：quota / timeout / auth / 5xx", () => {
		expect(classifyFailure("insufficient_quota").retryable).toBe(true);
		expect(classifyFailure("request timed out")).toEqual({ kind: "timeout", retryable: true });
		expect(classifyFailure("Unauthorized").retryable).toBe(false);
		expect(classifyFailure("upstream 503 error")).toEqual({ kind: "server", retryable: true });
	});

	test("abort 永不重试", () => {
		expect(classifyFailure("AbortError: signal is aborted without reason")).toEqual({ kind: "abort", retryable: false });
		expect(classifyFailure("operation was aborted")).toEqual({ kind: "abort", retryable: false });
	});

	test("unknown 不重试", () => {
		expect(classifyFailure("weird failure")).toEqual({ kind: "unknown", retryable: false });
		expect(classifyFailure("")).toEqual({ kind: "unknown", retryable: false });
	});

	test("端口号/版本号不被误认成状态码", () => {
		expect(classifyFailure("connect to 127.1.2.3:8080 failed")).toEqual({ kind: "unknown", retryable: false });
	});
});
describe("分类规则可配置（classify rules）", () => {
	test("fatalStatus 覆盖内置可重试（500 可被设成致命）", () => {
		expect(classifyFailure("anything", 500, { fatalStatus: [500] })).toEqual({ kind: "client", retryable: false });
	});

	test("retryStatus 把额外状态码设成可重试（409）", () => {
		expect(classifyFailure("anything", 409)).toEqual({ kind: "client", retryable: false });
		expect(classifyFailure("anything", 409, { retryStatus: [409] })).toEqual({ kind: "custom", retryable: true });
	});

	test("fatalKeywords 最高优先级（可把我能配置的 quota 设成致命）", () => {
		expect(classifyFailure("insufficient_quota", undefined, { fatalKeywords: ["insufficient_quota"] })).toEqual({ kind: "client", retryable: false });
	});

	test("retryKeywords 追加可重试关键词", () => {
		expect(classifyFailure("weird upstream glitch", undefined, { retryKeywords: ["glitch"] })).toEqual({ kind: "custom", retryable: true });
	});
});
