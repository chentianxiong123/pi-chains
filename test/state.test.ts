import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createGlobalState } from "../lib/state.js";
import { DEFAULT_CONFIG, type ResilienceConfig } from "../lib/config.js";

let dir: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-chains-state-"));
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

function makeConfig(file: string, overrides: Partial<ResilienceConfig["degrade"]> = {}, scoringOverrides: Partial<ResilienceConfig["scoring"]> = {}): ResilienceConfig {
	return {
		...DEFAULT_CONFIG,
		retry: { ...DEFAULT_CONFIG.retry, backoff: { baseDelayMs: 0, maxDelayMs: 0, multiplier: 1, jitter: 0 } },
		ttft: { firstTokenTimeoutMs: 0 },
		cooling: { cooldownMs: 60_000 },
		degrade: {
			...DEFAULT_CONFIG.degrade,
			enabled: true,
			persist: true,
			statePath: file,
			windowMs: 60_000,
			minSamples: 3,
			failureRate: 0.5,
			consecutiveFailures: 3,
			cooldownMs: 60_000,
			...overrides,
		},
		scoring: { ...DEFAULT_CONFIG.scoring, minSamples: 3, window: 10, ...scoringOverrides },
	};
}

let seq = 0;
function newFile() {
	seq++;
	return join(dir, `state-${seq}.json`);
}

describe("全局共享状态（文件 + 内存缓存）", () => {
	test("进程内两个 state 实例共享：A 失败降级 → B 看到 cooling + 样本", () => {
		const file = newFile();
		const cfg = makeConfig(file);
		const a = createGlobalState(cfg);
		const b = createGlobalState(cfg);
		expect(b.health.isHealthy("cpa/m1")).toBe(true);

		a.scoring.recordFailure("cpa/m1");
		a.scoring.recordFailure("cpa/m1");
		a.scoring.recordFailure("cpa/m1"); // minSamples3 + 失败率1.0 → 降级

		expect(a.health.isHealthy("cpa/m1")).toBe(false);
		expect(b.health.isHealthy("cpa/m1")).toBe(false);
		expect(b.health.remainingMs("cpa/m1")).toBeGreaterThan(0);
		expect(b.scoring.summary("cpa/m1").samples).toBe(3);
		expect(b.health.activeEntries().some(([k]) => k === "cpa/m1")).toBe(true);
	});

	test("失败率规则：1/3 失败不降级，2/4 达 0.5 才降级", () => {
		const file = newFile();
		const cfg = makeConfig(file, { failureRate: 0.5, consecutiveFailures: 99 });
		const s = createGlobalState(cfg);
		s.scoring.recordSuccess("cpa/m1", 500);
		s.scoring.recordSuccess("cpa/m1", 500);
		s.scoring.recordFailure("cpa/m1");
		expect(s.health.isHealthy("cpa/m1")).toBe(true); // 失败率 1/3 < 0.5
		s.scoring.recordFailure("cpa/m1");
		expect(s.health.isHealthy("cpa/m1")).toBe(false); // 失败率 2/4 = 0.5
	});

	test("连续失败规则：失败率低但连续失败达到阈值也降级", () => {
		const file = newFile();
		const cfg = makeConfig(file, { failureRate: 0.99, consecutiveFailures: 2, minSamples: 3 });
		const s = createGlobalState(cfg);
		for (let i = 0; i < 10; i++) s.scoring.recordSuccess("cpa/m1", 500);
		s.scoring.recordFailure("cpa/m1");
		expect(s.health.isHealthy("cpa/m1")).toBe(true);
		s.scoring.recordFailure("cpa/m1");
		expect(s.health.isHealthy("cpa/m1")).toBe(false);
	});

	test("一次成功清除 cooling 与连续失败计数", () => {
		const file = newFile();
		const s = createGlobalState(makeConfig(file));
		for (let i = 0; i < 3; i++) s.scoring.recordFailure("cpa/m1");
		expect(s.health.isHealthy("cpa/m1")).toBe(false);
		s.scoring.recordSuccess("cpa/m1", 300);
		expect(s.health.isHealthy("cpa/m1")).toBe(true);
	});

	test("重启/新实例继承持久化样本与冷却", () => {
		const file = newFile();
		const cfg = makeConfig(file, { cooldownMs: 60_000 });
		const a = createGlobalState(cfg);
		a.scoring.recordFailure("cpa/m1");
		a.scoring.recordFailure("cpa/m1");
		a.scoring.recordFailure("cpa/m1");
		expect(existsSync(file)).toBe(true);
		const b = createGlobalState(cfg);
		expect(b.health.isHealthy("cpa/m1")).toBe(false);
		expect(b.scoring.summary("cpa/m1").samples).toBe(3);
	});

	test("resetAll 清空共享文件，另一实例也看到清空", () => {
		const file = newFile();
		const cfg = makeConfig(file);
		const a = createGlobalState(cfg);
		const b = createGlobalState(cfg);
		for (let i = 0; i < 3; i++) a.scoring.recordFailure("cpa/m1");
		expect(b.health.isHealthy("cpa/m1")).toBe(false);
		a.resetAll();
		expect(b.health.isHealthy("cpa/m1")).toBe(true);
		expect(b.scoring.summary("cpa/m1").samples).toBe(0);
	});

	test("degrade.enabled=false：失败样本仍记录，但不触发降级", () => {
		const file = newFile();
		const s = createGlobalState(makeConfig(file, { enabled: false }));
		for (let i = 0; i < 5; i++) s.scoring.recordFailure("cpa/m1");
		expect(s.health.isHealthy("cpa/m1")).toBe(true);
		expect(s.scoring.summary("cpa/m1").samples).toBe(5);
	});

	test("persist=false：不创建状态文件", () => {
		const file = newFile();
		const s = createGlobalState(makeConfig(file, { persist: false }));
		for (let i = 0; i < 3; i++) s.scoring.recordFailure("cpa/m1");
		expect(existsSync(file)).toBe(false);
		expect(s.health.isHealthy("cpa/m1")).toBe(false); // 仅本进程内存仍降级
	});

	test("跨进程共享：子进程写失败样本，父进程实例看到降级", () => {
		const file = newFile();
		const cfg = makeConfig(file);
		const childCode = `
import { createGlobalState } from ${JSON.stringify(pathToFileURL(resolve(import.meta.dir, "../lib/state.ts")).href)};
const cfg = JSON.parse(process.env.CHILD_CFG);
const s = createGlobalState(cfg);
for (let i = 0; i < 3; i++) s.scoring.recordFailure("cpa/child");
process.stdout.write(JSON.stringify(s.health.activeEntries()));`;
		const res = spawnSync("bun", ["-e", childCode], { encoding: "utf8", timeout: 30_000, env: { ...process.env, CHILD_CFG: JSON.stringify(cfg) } });
		expect(res.status, `bun child failed: ${res.stderr}`).toBe(0);
		const parent = createGlobalState(cfg);
		expect(parent.health.isHealthy("cpa/child")).toBe(false);
		expect(parent.scoring.summary("cpa/child").samples).toBe(3);
		expect(parent.scoring.samples("cpa/child").every((x) => !x.ok)).toBe(true);
	});
});
