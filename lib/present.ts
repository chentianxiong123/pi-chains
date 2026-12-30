import type { ResilienceConfig } from "./config.js";
import type { Health } from "./health.js";
import { parseModelRef } from "./core.js";

// ============================================================================
// lib/present.ts —— 呈现层
// 只有两个位置：
//   1. setStatus("pi-chains", ...)      footer/状态栏常驻一行（虚拟链 → 当前物理模型）
//   2. setWidget("pi-chains", lines)    回退链明细（pi-web 底部可展开 / TUI 编辑器上方）
// 所有 ctx 访问都 try/catch，stale ctx 静默放弃，绝不拖垮请求。
// ============================================================================

export type ChainItemState = "waiting" | "active" | "retrying" | "ok" | "failed" | "cooling" | "skipped";

export interface ChainItemView {
	label: string;
	state: ChainItemState;
	attempts?: number;
	max?: number;
	note?: string;
}

export interface Presenter {
	attach(ctx: any): void;
	setSelection(model: { provider: string; id: string } | undefined): void;
	update(ctx: any, data: { chainId?: string | null; items?: ChainItemView[] }): void;
	setWorking(ctx: any, message?: string): void;
	announce(kind: "recovered" | "failover" | "error", label: string, attempts?: number, ctx?: any): void;
	dispose(): void;
}

const VIRTUAL_PROVIDER = "pi-chains";

function iconOf(state: ChainItemState): string {
	switch (state) {
		case "active": return "→";
		case "retrying": return "↻";
		case "ok": return "✓";
		case "failed": return "✗";
		case "cooling": return "❄";
		case "skipped": return "·";
		default: return "…";
	}
}

export function createPresenter(config: ResilienceConfig, health: Health): Presenter {
	let ctxRef: any;
	let selection: { provider: string; id: string } | undefined;
	let chainId: string | undefined;
	let items: ChainItemView[] = [];

	function isUi(ctx: any): boolean {
		if (!config.showStatus) return false;
		if (!ctx) return false;
		if (ctx.hasUI === false) return false;
		return Boolean(ctx.ui);
	}

	function showsRetryDetail(): boolean {
		return items.some((it) =>
			it.state === "retrying" || it.state === "failed" || it.state === "cooling" ||
			(it.state === "ok" && (it.attempts ?? 0) > 1) || Boolean(it.note),
		);
	}

	function statusLine(): string | undefined {
		if (items.length > 0) {
			const active = items.find((it) => it.state === "active" || it.state === "retrying") ?? items[0];
			// 物理模型直选（无链）：正常请求保持普通选择态，只在发生重试/异常时才显示重试状态
			if (!chainId && !showsRetryDetail()) {
				return selection ? `pi-chains: ${selection.provider}/${selection.id}` : undefined;
			}
			let line = `${chainId ? `pi-chains/${chainId}` : "pi-chains"} → ${active.label}`;
			if (active.attempts && active.max) line += ` (${active.attempts}/${active.max})`;
			if (active.note) line += `（${active.note}）`;
			const coolingCount = items.filter((it) => it.state === "cooling").length;
			if (coolingCount > 0) line += ` | 冷却 ${coolingCount}`;
			return line;
		}
		if (selection) return `pi-chains: ${selection.provider}/${selection.id}`;
		return undefined;
	}

	function widgetLines(): string[] | undefined {
		if (!config.showWidget) return undefined;
		if (items.length === 0) return undefined;
		if (!chainId && !showsRetryDetail()) return undefined;
		const lines = [chainId ? `pi-chains/${chainId} 回退链` : "pi-chains 单模型重试"];
		for (const it of items) {
			let detail = "";
			if (it.state === "active" || it.state === "retrying") {
				detail = `当前`;
				if (it.attempts && it.max) detail += ` ${it.attempts}/${it.max}`;
			} else if (it.state === "ok") {
				detail = it.attempts && it.attempts > 1 ? `成功（第 ${it.attempts} 次）` : "成功";
			} else if (it.state === "failed") {
				detail = "失败";
			} else if (it.state === "cooling") {
				const secs = Math.ceil(health.remainingMs(it.label) / 1000);
				detail = `冷却 ${secs}s`;
			} else if (it.state === "skipped") {
				detail = "跳过";
			} else {
				detail = "待命";
			}
			if (it.note && it.state !== "cooling") detail += ` · ${it.note}`;
			lines.push(`  ${iconOf(it.state)} ${it.label}  ${detail}`);
		}
		return lines;
	}

	function render(ctx?: any): void {
		const target = ctx ?? ctxRef;
		if (!isUi(target)) return;
		try {
			const status = statusLine();
			if (status) target.ui.setStatus("pi-chains", status);
			else target.ui.setStatus("pi-chains", undefined);
			if (config.showWidget) {
				const widget = widgetLines();
				if (widget) target.ui.setWidget("pi-chains", widget, { placement: "aboveEditor" });
				else target.ui.setWidget("pi-chains", undefined);
			}
		} catch {
			ctxRef = undefined;
		}
	}

	function initialItems(id: string): ChainItemView[] {
		const specs = config.chains[id] ?? [];
		const out: ChainItemView[] = [];
		for (const spec of specs) {
			const ref = parseModelRef(spec);
			if (ref) out.push({ label: `${ref.provider}/${ref.id}`, state: "waiting" });
		}
		return out;
	}

	return {
		attach(ctx: any) {
			ctxRef = ctx;
			if (ctx?.model) this.setSelection(ctx.model);
			else render(ctx);
		},

		setSelection(model) {
			if (model?.provider === VIRTUAL_PROVIDER && config.chains[model.id]) {
				selection = { provider: model.provider, id: model.id };
				chainId = model.id;
				items = initialItems(model.id);
			} else {
				// 物理模型直选：pi-chains 不显示常驻 UI（不参与请求/链，保持原生界面干净）
				selection = undefined;
				chainId = undefined;
				items = [];
			}
			render();
		},

		update(ctx, data) {
			if (ctx) ctxRef = ctx;
			if (data.chainId !== undefined) chainId = data.chainId ?? undefined;
			if (data.items !== undefined) items = data.items;
			render();
		},

		setWorking(ctx, message) {
			if (ctx?.mode !== "tui") return;
			try {
				if (typeof ctx.ui?.setWorkingMessage === "function") ctx.ui.setWorkingMessage(message);
			} catch {
				/* ignore */
			}
		},

		announce(kind, label, attempts, ctx) {
			if (!config.showStatus) return;
			const target = ctx ?? ctxRef;
			if (target?.hasUI === true) return; // TUI/web 由 status/widget 说话
			let line: string | undefined;
			if (kind === "recovered" && attempts && attempts > 1) {
				line = `[pi-chains] ${label} 重试 ${attempts - 1} 次后恢复`;
			} else if (kind === "failover") {
				line = `[pi-chains] ${label}`;
			} else if (kind === "error") {
				line = `[pi-chains] ${label}`;
			}
			if (!line) return;
			try { process.stderr.write(line + "\n"); } catch { /* ignore */ }
		},

		dispose() {
			const target = ctxRef;
			ctxRef = undefined;
			if (target && isUi(target)) {
				if (config.showWidget) {
					try { target.ui.setWidget("pi-chains", undefined); } catch { /* ignore */ }
				}
				try { target.ui.setStatus("pi-chains", undefined); } catch { /* ignore */ }
				try { target.ui.setWorkingMessage?.(); } catch { /* ignore */ }
			}
			selection = undefined;
			chainId = undefined;
			items = [];
		},
	};
}
