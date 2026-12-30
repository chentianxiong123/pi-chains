/**
 * test/smoke.test.ts —— 注册表面 + 懒挂钩 smoke test（stub API，不跑真 pi）
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import factory from "../extensions/pi-chains.js";

interface RegistrationLog {
	events: string[];
	handlers: Map<string, ((...args: any[]) => any)[]>;
	commands: string[];
	commandHandlers: Map<string, any>;
	virtualModels: any[];
	providers: { name: string; config: any }[];
	unregistered: string[];
}

function createApiStub(): { api: ExtensionAPI; log: RegistrationLog } {
	const log: RegistrationLog = {
		events: [],
		handlers: new Map(),
		commands: [],
		commandHandlers: new Map(),
		virtualModels: [],
		providers: [],
		unregistered: [],
	};
	const api = {
		on: ((event: string, handler: (...args: any[]) => any) => {
			log.events.push(event);
			const list = log.handlers.get(event) ?? [];
			list.push(handler);
			log.handlers.set(event, list);
			return () => {};
		}) as unknown as ExtensionAPI["on"],
		registerCommand: ((name: string, options?: any) => {
			log.commands.push(name);
			if (options?.handler) log.commandHandlers.set(name, options.handler);
		}) as unknown as ExtensionAPI["registerCommand"],
		registerVirtualModel: ((vm: any) => { log.virtualModels.push(vm); }) as unknown as ExtensionAPI["registerVirtualModel"],
		registerProvider: ((nameOrProvider: any, config?: any) => {
			if (typeof nameOrProvider === "string") log.providers.push({ name: nameOrProvider, config });
			else log.providers.push({ name: nameOrProvider?.id, config: nameOrProvider });
		}) as unknown as ExtensionAPI["registerProvider"],
		unregisterProvider: ((name: string) => { log.unregistered.push(name); }) as unknown as ExtensionAPI["unregisterProvider"],
	} as unknown as ExtensionAPI;
	return { api, log };
}

const m1 = { provider: "fake", id: "m1", api: "openai-completions", input: ["text"], reasoning: false };
const m2 = { provider: "fake", id: "m2", api: "openai-completions", input: ["text"], reasoning: false };

function makeProvider() {
	const origStream = () => { throw new Error("stub stream should not be called"); };
	const origSimple = () => { throw new Error("stub streamSimple should not be called"); };
	return { id: "fake", name: "fake", stream: origStream, streamSimple: origSimple };
}

function makeCtx(selected: any, provider: any = makeProvider()): any {
	const models = [m1, m2];
	return {
		model: selected,
		mode: "print",
		hasUI: false,
		ui: { setStatus() {}, setWidget() {}, setWorkingMessage() {}, notify() {} },
		sessionManager: { getSessionId: () => "s1", getSessionFile: () => "/tmp/s1" },
		modelRegistry: {
			find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id),
			getAll: () => [...models],
			getProvider: (id: string) => (id === "fake" ? provider : undefined),
		},
	};
}

async function fire(log: RegistrationLog, event: string, payload: any, ctx: any) {
	for (const handler of log.handlers.get(event) ?? []) await handler(payload, ctx);
}

let cfgFile: string;
let cfgAllFile: string;
let cfgCompactionFile: string;
let cfgEditableFile: string;

beforeAll(() => {
	cfgFile = join(tmpdir(), `pi-chains-smoke-${process.pid}.json`);
	writeFileSync(cfgFile, JSON.stringify({
		enabled: true,
		chains: { auto: ["fake/m1", "fake/m2"] },
		degrade: { persist: false },
	}));
	cfgAllFile = join(tmpdir(), `pi-chains-smoke-all-${process.pid}.json`);
	writeFileSync(cfgAllFile, JSON.stringify({
		enabled: true,
		chains: { auto: ["fake/m1", "fake/m2"] },
		retry: { scope: "all" },
		degrade: { persist: false },
	}));
	cfgCompactionFile = join(tmpdir(), `pi-chains-smoke-compaction-${process.pid}.json`);
	writeFileSync(cfgCompactionFile, JSON.stringify({
		enabled: true,
		chains: { auto: ["fake/m1"] },
		compaction: { enabled: true, models: ["fake/m2"], fallbackToChain: true },
		degrade: { persist: false },
	}));
	cfgEditableFile = join(tmpdir(), `pi-chains-smoke-edit-${process.pid}.json`);
	writeFileSync(cfgEditableFile, JSON.stringify({
		enabled: true,
		chains: { auto: ["fake/m1", "fake/m2"] },
		degrade: { persist: false },
	}));
	process.env.PI_CHAINS_CONFIG = cfgFile;
});

afterAll(() => {
	delete process.env.PI_CHAINS_CONFIG;
	rmSync(cfgFile, { force: true });
	rmSync(cfgAllFile, { force: true });
	rmSync(cfgCompactionFile, { force: true });
	rmSync(cfgEditableFile, { force: true });
});

describe("pi-chains 注册表面", () => {
	test("注册虚拟模型 pi-chains/auto + /pi-chains 命令 + 生命周期事件", () => {
		const { api, log } = createApiStub();
		factory(api);
		expect(log.virtualModels.map((v) => `${v.provider}/${v.id}`)).toEqual(["pi-chains/auto"]);
		expect(typeof log.virtualModels[0].route).toBe("function");
		expect(log.commands).toContain("pi-chains");
		for (const ev of ["session_start", "model_select", "session_before_switch", "session_shutdown", "session_before_fork", "session_before_compact"]) {
			expect(log.events, `应监听 ${ev}`).toContain(ev);
		}
	});

	test("route：cache-first 默认策略——冷启动链顺序，previous 健康粘住，retry 避开 failed", () => {
		const { api, log } = createApiStub();
		factory(api);
		const vm = log.virtualModels[0];
		const ctx = makeCtx(undefined);
		const baseReq = { thinkingLevel: "off", messages: [] };
		expect(vm.route({ ...baseReq, reason: "user" }, ctx).model).toEqual(m1);
		// cache-first：previous 健康 → 粘住 m2（保缓存）
		expect(vm.route({ ...baseReq, reason: "continuation", previous: { model: m2 } }, ctx).model).toEqual(m2);
		expect(vm.route({ ...baseReq, reason: "retry", failed: { model: m1 } }, ctx).model).toEqual(m2);
	});
});

describe("懒挂钩：只对虚拟模型生效", () => {
	test("session_start 选虚拟模型 → 包装链 provider；切到物理模型 → 卸载恢复原函数", async () => {
		const { api, log } = createApiStub();
		factory(api);
		const provider = makeProvider();
		const originalStream = provider.stream;

		const virtualModel = { provider: "pi-chains", id: "auto", api: "pi-virtual" };
		const ctxVirtual = makeCtx(virtualModel, provider);
		await fire(log, "session_start", {}, ctxVirtual);
		expect(provider.stream).not.toBe(originalStream);
		expect(log.providers.map((p) => p.name)).toContain("fake");

		const physicalModel = { ...m1 };
		await fire(log, "model_select", { model: physicalModel }, ctxVirtual);
		expect(provider.stream).toBe(originalStream);
	});

	test("session_start 选物理模型（默认 scope=virtual）→ 不包装 provider、不注册钩子", async () => {
		const { api, log } = createApiStub();
		factory(api);
		const provider = makeProvider();
		const originalStream = provider.stream;
		const ctx = makeCtx({ ...m1 }, provider);
		await fire(log, "session_start", {}, ctx);
		expect(provider.stream).toBe(originalStream);
		expect(log.providers).toEqual([]);
	});

	test("retry.scope=all：物理模型也包装 provider（仅显式配置）", async () => {
		const { api, log } = createApiStub();
		process.env.PI_CHAINS_CONFIG = cfgAllFile;
		try {
			factory(api);
			const provider = makeProvider();
			const originalStream = provider.stream;
			const ctx = makeCtx({ ...m1 }, provider);
			await fire(log, "session_start", {}, ctx);
			expect(provider.stream).not.toBe(originalStream);
			expect(log.providers.map((p) => p.name)).toContain("fake");
		} finally {
			process.env.PI_CHAINS_CONFIG = cfgFile;
		}
	});
});
describe("实验性：专用压缩模型", () => {
	test("compaction 开启：route(reason=direct) 走压缩候选，user 仍走普通链", () => {
		const { api, log } = createApiStub();
		process.env.PI_CHAINS_CONFIG = cfgCompactionFile;
		try {
			factory(api);
			const vm = log.virtualModels[0];
			const ctx = makeCtx(undefined);
			const base = { thinkingLevel: "off", messages: [] };
			expect(vm.route({ ...base, reason: "direct" }, ctx).model).toEqual(m2);
			expect(vm.route({ ...base, reason: "user" }, ctx).model).toEqual(m1);
		} finally {
			process.env.PI_CHAINS_CONFIG = cfgFile;
		}
	});

	test("compaction 默认关闭：direct 仍走普通链", () => {
		const { api, log } = createApiStub();
		factory(api);
		const vm = log.virtualModels[0];
		const ctx = makeCtx(undefined);
		expect(vm.route({ thinkingLevel: "off", messages: [], reason: "direct" }, ctx).model).toEqual(m1);
	});
});
describe("交互命令：order / strategy", () => {
	test("/pi-chains order：用 select 弹窗调优先级并写回配置", async () => {
		const { api, log } = createApiStub();
		process.env.PI_CHAINS_CONFIG = cfgEditableFile;
		try {
			factory(api);
			const handler = log.commandHandlers.get("pi-chains");
			expect(typeof handler).toBe("function");
			let selectStep = 0;
			const notices: string[] = [];
			const ctx: any = {
				hasUI: true,
				model: { provider: "pi-chains", id: "auto", api: "pi-virtual" },
				ui: {
					select: async () => {
						selectStep++;
						if (selectStep === 1) return "fake/m2"; // 选择要调整的模型
						if (selectStep === 2) return "置顶";    // 操作
						return "完成/退出";
					},
					notify: (m: string) => notices.push(m),
					setStatus() {}, setWidget() {}, setWorkingMessage() {},
				},
			};
			await handler("order", ctx);
			const raw = JSON.parse(require("node:fs").readFileSync(cfgEditableFile, "utf8"));
			expect(raw.chains.auto).toEqual(["fake/m2", "fake/m1"]);
			expect(notices.some((n) => n.includes("fake/m2 → fake/m1"))).toBe(true);
		} finally {
			process.env.PI_CHAINS_CONFIG = cfgFile;
		}
	});

	test("/pi-chains strategy：选择 fastest 预设写回配置权重", async () => {
		writeFileSync(cfgEditableFile, JSON.stringify({
			enabled: true,
			chains: { auto: ["fake/m1", "fake/m2"] },
			scoring: { strategy: "cache-first" },
			degrade: { persist: false },
		}));
		const { api, log } = createApiStub();
		process.env.PI_CHAINS_CONFIG = cfgEditableFile;
		try {
			factory(api);
			const handler = log.commandHandlers.get("pi-chains");
			const notices: string[] = [];
			const ctx: any = {
				hasUI: true,
				ui: {
					select: async (_title: string, options: string[]) => options.find((o) => o.startsWith("fastest —")),
					notify: (m: string) => notices.push(m),
					setStatus() {}, setWidget() {}, setWorkingMessage() {},
				},
			};
			await handler("strategy", ctx);
			const raw = JSON.parse(require("node:fs").readFileSync(cfgEditableFile, "utf8"));
			expect(raw.scoring.strategy).toBe("fastest");
			expect(raw.scoring.successRateWeight).toBe(30);
			expect(notices.some((n) => n.includes("fastest"))).toBe(true);
		} finally {
			process.env.PI_CHAINS_CONFIG = cfgFile;
		}
	});
});
