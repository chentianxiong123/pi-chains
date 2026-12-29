/**
 * test/smoke.test.ts —— 注册表面 smoke test（stub API，不跑真 pi）
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import factory from "../extensions/pi-chains.js";

interface RegistrationLog {
	events: string[];
	commands: string[];
	virtualModels: any[];
	providers: any[];
}

function createApiStub(): { api: ExtensionAPI; log: RegistrationLog } {
	const log: RegistrationLog = { events: [], commands: [], virtualModels: [], providers: [] };
	const api = {
		on: ((event: string) => { log.events.push(event); return () => {}; }) as unknown as ExtensionAPI["on"],
		registerCommand: ((name: string) => { log.commands.push(name); }) as unknown as ExtensionAPI["registerCommand"],
		registerVirtualModel: ((vm: any) => { log.virtualModels.push(vm); }) as unknown as ExtensionAPI["registerVirtualModel"],
		registerProvider: ((p: any) => { log.providers.push(p); }) as unknown as ExtensionAPI["registerProvider"],
	} as unknown as ExtensionAPI;
	return { api, log };
}

let cfgFile: string;

beforeAll(() => {
	cfgFile = join(tmpdir(), `pi-chains-smoke-${process.pid}.json`);
	writeFileSync(cfgFile, JSON.stringify({
		enabled: true,
		chains: { auto: ["fake/m1", "fake/m2"] },
		degrade: { persist: false },
	}));
	process.env.PI_CHAINS_CONFIG = cfgFile;
});

afterAll(() => {
	delete process.env.PI_CHAINS_CONFIG;
	rmSync(cfgFile, { force: true });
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

	test("route：冷启动按链顺序；retry 避开 failed 模型", () => {
		const { api, log } = createApiStub();
		factory(api);
		const vm = log.virtualModels[0];
		const m1 = { provider: "fake", id: "m1" };
		const m2 = { provider: "fake", id: "m2" };
		const ctx: any = {
			sessionManager: { getSessionId: () => "s1", getSessionFile: () => "/tmp/s1" },
			modelRegistry: { find: (p: string, id: string) => (p === "fake" && id === "m1" ? m1 : p === "fake" && id === "m2" ? m2 : undefined) },
		};
		const baseReq = { thinkingLevel: "off", messages: [] };
		// 动态评分冷启动：按链顺序（不看 previous 粘性）
		expect(vm.route({ ...baseReq, reason: "user" }, ctx).model).toEqual(m1);
		expect(vm.route({ ...baseReq, reason: "continuation", previous: { model: m2 } }, ctx).model).toEqual(m1);
		expect(vm.route({ ...baseReq, reason: "retry", failed: { model: m1 } }, ctx).model).toEqual(m2);
	});
});
