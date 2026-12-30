import { describe, expect, test } from "bun:test";
import { createPresenter } from "../lib/present.js";
import { createHealth } from "../lib/health.js";
import { DEFAULT_CONFIG, type ResilienceConfig } from "../lib/config.js";

function makeCtx(hasUI = true, mode = "tui") {
	const statuses: [string, string | undefined][] = [];
	const widgets: [string, string[] | undefined][] = [];
	const working: (string | undefined)[] = [];
	return {
		statuses, widgets, working,
		ctx: {
			hasUI, mode,
			model: { provider: "pi-chains", id: "auto" },
			ui: {
				setStatus: (k: string, v: string | undefined) => statuses.push([k, v]),
				setWidget: (k: string, v: string[] | undefined) => widgets.push([k, v]),
				setWorkingMessage: (m?: string) => working.push(m),
			},
		} as any,
	};
}

const config: ResilienceConfig = {
	...DEFAULT_CONFIG,
	showWidget: true,
	chains: { auto: ["cpa/a", "cpa/b"] },
};

describe("presenter：底部一行 + 链 widget", () => {
	test("attach 虚拟模型 → status 显示虚拟名，widget 显示回退链", () => {
		const health = createHealth(60_000);
		const p = createPresenter(config, health);
		const { ctx, statuses, widgets } = makeCtx();
		p.attach(ctx);
		expect(statuses.at(-1)?.[1]).toContain("pi-chains/auto");
		const w = widgets.at(-1)?.[1];
		expect(w?.[0]).toContain("pi-chains/auto 回退链");
		expect(w?.join("\n")).toContain("cpa/a");
		expect(w?.join("\n")).toContain("cpa/b");
	});

	test("update 重试中 → status 带 attempts/max 与原因；widget 显示冷却时长", () => {
		const health = createHealth(60_000);
		const p = createPresenter(config, health);
		const { ctx, statuses, widgets } = makeCtx();
		p.attach(ctx);
		health.markCooling({ provider: "cpa", id: "b" }, "HTTP 500");
		p.update(ctx, {
			chainId: "auto",
			items: [
				{ label: "cpa/a", state: "retrying", attempts: 2, max: 3, note: "错误(HTTP 500)，等 3s" },
				{ label: "cpa/b", state: "cooling" },
			],
		});
		const status = statuses.at(-1)?.[1] ?? "";
		expect(status).toContain("pi-chains/auto → cpa/a (2/3)");
		expect(status).toContain("错误(HTTP 500)");
		expect(status).toContain("冷却 1");
		const w = widgets.at(-1)?.[1]?.join("\n") ?? "";
		expect(w).toContain("↻ cpa/a");
		expect(w).toContain("❄ cpa/b");
		expect(w).toMatch(/冷却 \d+s/);
	});

	test("setWorking 只在 TUI 生效", () => {
		const health = createHealth(60_000);
		const p = createPresenter(config, health);
		const tui = makeCtx(true, "tui");
		p.setWorking(tui.ctx, "正在重试");
		expect(tui.working.at(-1)).toBe("正在重试");
		const rpc = makeCtx(true, "rpc");
		p.setWorking(rpc.ctx, "正在重试");
		expect(rpc.working.length).toBe(0);
	});

	test("announce：非 UI 写 stderr，UI 静默", () => {
		const health = createHealth(60_000);
		const p = createPresenter(config, health);
		const lines: string[] = [];
		const orig = process.stderr.write.bind(process.stderr);
		(process.stderr as any).write = (c: any) => { lines.push(String(c)); return true; };
		try {
			p.announce("recovered", "cpa/a", 3, { hasUI: false });
			p.announce("recovered", "cpa/a", 1, { hasUI: false });
			p.announce("failover", "主 cpa/a 不可用，切到 cpa/b", undefined, { hasUI: false });
			p.announce("failover", "TUI 不该出现", undefined, { hasUI: true });
		} finally {
			(process.stderr as any).write = orig;
		}
		expect(lines.join("")).toContain("[pi-chains] cpa/a 重试 2 次后恢复");
		const t = lines.join("");
		expect(t).not.toContain("一次成功");
		expect(t).toContain("切到 cpa/b");
	});

	test("dispose 清理 status/widget", () => {
		const health = createHealth(60_000);
		const p = createPresenter(config, health);
		const { ctx, statuses, widgets } = makeCtx();
		p.attach(ctx);
		p.dispose();
		expect(statuses.at(-1)?.[1]).toBeUndefined();
		expect(widgets.at(-1)?.[1]).toBeUndefined();
	});
});
describe("presenter：物理模型直选不显示常驻 UI", () => {
	test("虚拟模型有 status/widget；切到物理模型后清空", () => {
		const health = createHealth(60_000);
		const p = createPresenter(config, health);
		const { ctx, statuses, widgets } = makeCtx();
		p.attach(ctx); // ctx.model = pi-chains/auto
		expect(statuses.at(-1)?.[1]).toContain("pi-chains/auto");
		p.setSelection({ provider: "cpa", id: "sensenova-6.9-flash" });
		expect(statuses.at(-1)?.[1]).toBeUndefined();
		expect(widgets.at(-1)?.[1]).toBeUndefined();
	});
});
describe("presenter：showWidget 默认关闭（底部 UI 降级）", () => {
	test("showWidget=false 时不调用 setWidget，只保留 status 行", () => {
		const health = createHealth(60_000);
		const p = createPresenter({ ...config, showWidget: false }, health);
		const { ctx, statuses, widgets } = makeCtx();
		p.attach(ctx);
		expect(statuses.at(-1)?.[1]).toContain("pi-chains/auto");
		expect(widgets.length).toBe(0);
		p.update(ctx, { chainId: "auto", items: [{ label: "cpa/a", state: "retrying", attempts: 1, max: 3 }] });
		expect(widgets.length).toBe(0);
	});
});
