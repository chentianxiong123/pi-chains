/**
 * test/e2e.test.ts —— 端到端（真 pi 进程 + 本地假供应商 + 虚拟模型链，不真用 LLM）
 *
 * 每个用例独立临时 PI_CODING_AGENT_DIR，不碰 ~/.pi/agent；假供应商 127.0.0.1。
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createMockServer, type MockServer } from "./mock-server.js";

const REPO = "/mnt/shared/pi-chains";

function makeEnv(agentDir: string, configFile: string): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const k of Object.keys(env)) {
		if (k.startsWith("PI_")) delete env[k];
	}
	env.PI_CODING_AGENT_DIR = agentDir;
	env.PI_CODING_AGENT_SESSION_DIR = join(agentDir, "sessions");
	env.PI_CHAINS_CONFIG = configFile;
	return env;
}

async function runCase(options: {
	byModel: Record<string, number[]>;
	maxAttempts: number;
	model?: string;
	scope?: "virtual" | "all";
	settingsRetry?: boolean;
}): Promise<{ status: number | null; out: string; err: string; mock: MockServer; cleanup: () => void }> {
	const mock = createMockServer({ byModel: options.byModel });
	const baseUrl = await mock.listen();
	const agentDir = mkdtempSync(join(tmpdir(), "pi-e2e-agent-"));
	mkdirSync(join(agentDir, "extensions"), { recursive: true });

	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fake: {
					name: "fake",
					baseUrl,
					api: "openai-completions",
					apiKey: "test",
					models: [
						{ id: "primary", name: "primary", reasoning: false, input: ["text"], contextWindow: 64000, maxTokens: 4096 },
						{ id: "fallback", name: "fallback", reasoning: false, input: ["text"], contextWindow: 64000, maxTokens: 4096 },
					],
				},
			},
		}),
	);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "fake", defaultModel: "primary", retry: { enabled: options.settingsRetry === true, maxRetries: 3, baseDelayMs: 20 } }),
	);
	const configFile = join(tmpdir(), `pi-chains-e2e-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
	writeFileSync(
		configFile,
		JSON.stringify({
			enabled: true,
			chains: { auto: ["fake/primary", "fake/fallback"] },
			retry: {
				scope: options.scope ?? "virtual",
				maxAttempts: options.maxAttempts,
				backoff: { baseDelayMs: 10, maxDelayMs: 10, multiplier: 1, jitter: 0 },
			},
			ttft: { firstTokenTimeoutMs: 0 },
			cooling: { cooldownMs: 60_000 },
			degrade: { persist: false },
		}),
	);
	symlinkSync(REPO, join(agentDir, "extensions", "pi-chains"));

	const env = makeEnv(agentDir, configFile);
	const child = spawn(
		"pi",
		["--print", "--no-extensions", "-e", `${REPO}/extensions/pi-chains.ts`, "--model", options.model ?? "pi-chains/auto", "Reply with exactly: PONG"],
		{ env, stdio: ["ignore", "pipe", "pipe"] },
	);
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (err += d));
	const status = await new Promise<number | null>((resolve) => {
		const t = setTimeout(() => child.kill("SIGTERM"), 90_000);
		child.on("close", (c) => { clearTimeout(t); resolve(c); });
	});

	const cleanup = () => {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(configFile, { force: true });
		void mock.close();
	};
	return { status, out, err, mock, cleanup };
}

describe("E2E：真 pi + 本地假供应商 + 虚拟模型链", () => {
	test("模型内重试：主模型 500×1 → 同模型重试成功，不切备用", async () => {
		const r = await runCase({ byModel: { primary: [500, 200], fallback: [200] }, maxAttempts: 3 });
		try {
			expect(r.status, `pi 退出码非 0，stderr=${r.err.slice(-500)}`).toBe(0);
			expect(r.out).toContain("PONG");
			expect(r.mock.getCalls("primary")).toBe(2);
			expect(r.mock.getCalls("fallback")).toBe(0);
		} finally {
			r.cleanup();
		}
	}, 100_000);

	test("跨模型兜底：主模型 500 打满重试 → 冷却切备用 PONG", async () => {
		const r = await runCase({ byModel: { primary: [500], fallback: [200] }, maxAttempts: 2 });
		try {
			expect(r.status, `pi 退出码非 0，stderr=${r.err.slice(-500)}`).toBe(0);
			expect(r.out).toContain("PONG");
			expect(r.mock.getCalls("primary")).toBe(2);
			expect(r.mock.getCalls("fallback")).toBeGreaterThanOrEqual(1);
		} finally {
			r.cleanup();
		}
	}, 100_000);

	test("物理模型直选（无虚拟模型）：插件不拦截，由 pi 内置 retry 重试成功，不切备用", async () => {
		const r = await runCase({ byModel: { primary: [500, 200], fallback: [200] }, maxAttempts: 3, model: "fake/primary", settingsRetry: true });
		try {
			expect(r.status, `pi 退出码非 0，stderr=${r.err.slice(-500)}`).toBe(0);
			expect(r.out).toContain("PONG");
			expect(r.mock.getCalls("primary")).toBe(2);
			expect(r.mock.getCalls("fallback")).toBe(0);
		} finally {
			r.cleanup();
		}
	}, 100_000);

	test("物理模型直选 + 插件 scope=virtual 且内置 retry 关闭：插件完全不重试（只 1 次请求）", async () => {
		const r = await runCase({ byModel: { primary: [500, 200], fallback: [200] }, maxAttempts: 3, model: "fake/primary", settingsRetry: false });
		try {
			expect(r.status).not.toBe(0);
			expect(r.mock.getCalls("primary")).toBe(1);
			expect(r.mock.getCalls("fallback")).toBe(0);
		} finally {
			r.cleanup();
		}
	}, 100_000);

	test("虚拟链全失败：返回不可重试终局错误，pi 内置 retry 不重复触发", async () => {
		const r = await runCase({
			byModel: { primary: [500], fallback: [500] },
			maxAttempts: 1,
			settingsRetry: true,
		});
		try {
			expect(r.status).not.toBe(0);
			expect(r.mock.getCalls("primary"), `stderr=${r.err} calls=${r.mock.getCalls("primary")}/${r.mock.getCalls("fallback")}`).toBe(1);
			expect(r.mock.getCalls("fallback")).toBe(1);
		} finally {
			r.cleanup();
		}
	}, 100_000);
});
