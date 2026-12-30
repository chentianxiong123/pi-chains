import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type {
	Api,
	AssistantMessageEventStream,
	Model,
	StreamOptions,
	TranscriptContext,
} from "@earendil-works/pi-ai";
import * as piAiRuntime from "@earendil-works/pi-ai";
import { loadConfig, SCORING_STRATEGIES, configFilePath } from "../lib/config.js";
import { createPresenter } from "../lib/present.js";
import { createExecutor, type ModelRef, type SessionStats } from "../lib/executor.js";
import { createGlobalState } from "../lib/state.js";
import { pickRouteModel } from "../lib/chains.js";
import { debug, keyOf, parseModelRef } from "../lib/core.js";

// ============================================================================
// extensions/pi-chains.ts —— 接入层（懒挂钩：只有虚拟模型请求才拦截）
//
// 方向：
//   - 虚拟模型 pi-chains/<chain> = 用户配置的回退链（官方 registerVirtualModel）
//   - 重试层独立（lib/retry.ts）；默认 retry.scope="virtual"：
//       * 选中虚拟模型 → 安装请求钩子（只覆盖链候选用到的 API/provider）
//       * 物理模型直选 → 卸载钩子，完全走 pi 原生流 + pi 内置 retry（零插件开销）
//       * retry.scope="all" → 物理模型也走插件重试（需自行关内置 retry）
//   - 全局模型健康/评分/降级 = 跨进程共享状态文件（lib/state.ts）
// 双运行时：
//   - pi-rust 0.13：getProvider 只有 id/name/auth → registerProvider(api, streamSimple)
//     覆盖 API 流；切回物理/关闭时 unregisterProvider 恢复原生 API
//   - JS pi 1.10：包装 provider 对象的 stream/streamSimple；卸载时恢复原函数
// ============================================================================

const VIRTUAL_PROVIDER = "pi-chains";

const BUILTIN_STREAM_EXPORT: Record<string, string> = {
	"openai-completions": "streamSimpleOpenAICompletions",
	"openai-responses": "streamSimpleOpenAIResponses",
	"anthropic-messages": "streamSimpleAnthropic",
	"azure-openai-responses": "streamSimpleAzureOpenAIResponses",
	"openai-codex-responses": "streamSimpleOpenAICodexResponses",
	"google-generative-ai": "streamSimpleGoogle",
	"google-vertex": "streamSimpleGoogleVertex",
	"mistral-conversations": "streamSimpleMistral",
};

export default function (pi: ExtensionAPI) {
	const config = loadConfig();
	if (!config.enabled) {
		debug("pi-chains disabled");
		return;
	}

	const state = createGlobalState(config);
	const health = state.health;
	const scoring = state.scoring;
	const presenter = createPresenter(config, health);
	const stats: SessionStats = { attempts: 0, retried: 0, recovered: 0, failedOver: 0, switched: 0, gaveUp: 0 };
	const executor = createExecutor({
		config,
		health,
		presenter,
		stats,
		scoring,
		recordOutcome: {
			success: (m, ttftMs) => state.recordChainSuccess(m, ttftMs),
			failure: (m, error) => state.recordChainFailure(m, error),
		},
	});

	/** JS pi：provider 原始 stream（包装前捕获） */
	const origStreams = new Map<string, {
		stream?: (m: Model<Api>, c: TranscriptContext, o?: StreamOptions) => AssistantMessageEventStream;
		streamSimple?: (m: Model<Api>, c: TranscriptContext, o?: StreamOptions) => AssistantMessageEventStream;
	}>();
	/** JS pi：已包装的 provider（保存 base + 原函数，用于卸载恢复） */
	const nativeWraps = new Map<string, { base: any; origStream: any; origSimple: any }>();
	/** pi-rust：已覆盖流实现的 api → 注册的 synthetic provider 名（用于 unregister 恢复） */
	const apiWraps = new Map<string, string>();
	/** 当前已安装钩子的目标签名；相同则不重复安装 */
	let installedSignature: string | undefined;

	let activeCtx: any;

	function resolveModels(ctx: any, specs: string[]): Model<Api>[] {
		const out: Model<Api>[] = [];
		for (const spec of specs) {
			const ref = parseModelRef(spec);
			if (!ref) { debug(`invalid model ref: ${spec}`); continue; }
			let m: Model<Api> | undefined;
			try {
				m = ctx?.modelRegistry?.find?.(ref.provider, ref.id) as Model<Api> | undefined;
			} catch { /* stale */ }
			if (m) out.push(m);
			else debug(`candidate not found: ${ref.provider}/${ref.id}`);
		}
		return out;
	}

	function resolveRefs(ctx: any, specs: string[]): ModelRef[] {
		return resolveModels(ctx, specs).map((m) => ({ provider: m.provider, id: m.id }));
	}

	function selectedVirtualChain(model: any): string | undefined {
		if (!model || model.provider !== VIRTUAL_PROVIDER) return undefined;
		const id = typeof model.id === "string" ? model.id : undefined;
		if (!id) return undefined;
		const specs = config.chains[id];
		return Array.isArray(specs) && specs.length > 0 ? id : undefined;
	}

	function currentChainId(ctx: any): string | undefined {
		return selectedVirtualChain(ctx?.model);
	}

	// ---- 注册虚拟模型（官方机制；链 = 虚拟模型） ----
	for (const [chainId, specs] of Object.entries(config.chains)) {
		if (!Array.isArray(specs) || specs.length === 0) continue;
		pi.registerVirtualModel({
			provider: VIRTUAL_PROVIDER,
			id: chainId,
			name: `pi-chains ${chainId}`,
			thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
			input: ["text", "image"],
			route(request: ModelRouteRequest, ctx: ExtensionContext): ModelRoute {
				const models = resolveModels(ctx, specs);
				if (models.length === 0) {
					throw new Error(`pi-chains/${chainId}: 链上没有可用模型（检查配置里的 provider/model）`);
				}
				// 兜底确保钩子已挂（正常由 session_start/model_select 安装）
				if (!installedSignature) installHooks(ctx, ctx.model);
				const scoringForRoute = config.scoring.enabled ? scoring : undefined;
				let chosen: Model<Api> | undefined;
				// 实验性：专用压缩模型（官方 route 的 direct 也包含扩展直接调用，不仅压缩摘要）
				if (config.compaction.enabled && request.reason === "direct") {
					const compactionModels = resolveModels(ctx, config.compaction.models);
					if (compactionModels.length > 0) {
						try {
							chosen = pickRouteModel(request, compactionModels, health, scoringForRoute);
							debug(`route pi-chains/${chainId} direct -> compaction ${keyOf(chosen)}`);
						} catch (e) {
							if (!config.compaction.fallbackToChain) throw e;
							debug(`compaction route fallback to chain: ${e instanceof Error ? e.message : String(e)}`);
						}
					} else if (config.compaction.models.length > 0 && !config.compaction.fallbackToChain) {
						throw new Error("pi-chains: 专用压缩模型不可用（检查 compaction.models 配置）");
					}
				}
				if (!chosen) chosen = pickRouteModel(request, models, health, scoringForRoute);
				debug(`route pi-chains/${chainId} (${request.reason}) -> ${keyOf(chosen)}`);
				return { model: chosen, thinkingLevel: request.thinkingLevel };
			},
		});
	}

	// ---- 内置流调用（pi-rust 用，绕过自身覆盖防递归） ----
	function hasBuiltinStream(api: string): boolean {
		const ns = piAiRuntime as any;
		const name = BUILTIN_STREAM_EXPORT[api];
		if (name) return typeof ns[name] === "function";
		if (api === "bedrock-converse-stream") return typeof ns.bedrockConverseStreamApi === "function";
		if (api === "pi-messages") return typeof ns.piMessagesApi === "function";
		return !apiWraps.has(api) && typeof ns.streamSimple === "function";
	}

	function callBuiltin(model: Model<Api>, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream {
		const ns = piAiRuntime as any;
		const api = model.api;
		const name = BUILTIN_STREAM_EXPORT[api];
		if (name && typeof ns[name] === "function") return ns[name](model, context, options);
		if (api === "bedrock-converse-stream" && typeof ns.bedrockConverseStreamApi === "function") {
			return ns.bedrockConverseStreamApi().streamSimple(model, context, options);
		}
		if (api === "pi-messages" && typeof ns.piMessagesApi === "function") {
			return ns.piMessagesApi().streamSimple(model, context, options);
		}
		if (!apiWraps.has(api) && typeof ns.streamSimple === "function") {
			return ns.streamSimple(model, context, options);
		}
		throw new Error(`pi-chains: 没有可用的内置流实现（api=${api}）`);
	}

	function callBuiltinForRef(ctx: any, mi: ModelRef, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream {
		const model = ctx?.modelRegistry?.find?.(mi.provider, mi.id) as Model<Api> | undefined;
		if (!model) throw new Error(`候选不可用: ${mi.provider}/${mi.id}`);
		return callBuiltin(model, context, options);
	}

	function makeStreamForCall(
		ctx: any,
		model: Model<Api>,
		context: TranscriptContext,
		options: StreamOptions | undefined,
		produce: (opts?: StreamOptions) => AssistantMessageEventStream,
		fallbackProduce: (mi: ModelRef, opts?: StreamOptions) => AssistantMessageEventStream,
	): AssistantMessageEventStream {
		const modelInfo: ModelRef = { provider: model.provider, id: model.id };
		const chainId = currentChainId(ctx);
		let candidates: ModelRef[] = [modelInfo];
		if (chainId) {
			const resolved = resolveRefs(ctx, config.chains[chainId]);
			candidates = resolved.some((c) => keyOf(c) === keyOf(modelInfo)) ? resolved : [modelInfo, ...resolved];
		}
		return executor.resilienceStream({
			produce,
			model: modelInfo,
			candidates,
			chainId,
			fallbackProduce,
			context,
			options,
			ctx,
		});
	}

	// ---- pi-rust：按 API 覆盖 streamSimple ----
	function wrapApi(api: string) {
		if (!api || apiWraps.has(api)) return;
		if (!hasBuiltinStream(api)) { debug(`wrapApi ${api}: no builtin stream export, skip`); return; }
		const providerName = `pi-chains-api-${api.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
		apiWraps.set(api, providerName);
		pi.registerProvider(providerName, {
			api,
			streamSimple: (model: Model<Api>, context: TranscriptContext, options?: StreamOptions) => {
				const ctx = activeCtx;
				if (!ctx) return callBuiltin(model, context, options);
				return makeStreamForCall(
					ctx,
					model,
					context,
					options,
					(opts) => callBuiltin(model, context, opts ?? options),
					(mi, opts) => callBuiltinForRef(ctx, mi, context, opts ?? options),
				) as any;
			},
		});
		debug(`wrapApi ${api}: registered via ${providerName}`);
	}

	// ---- JS pi：包装 provider 对象 ----
	function wrapNativeProvider(providerId: string | undefined, ctx: any) {
		if (!providerId || providerId === VIRTUAL_PROVIDER || nativeWraps.has(providerId)) return;
		let base: any;
		try {
			base = ctx?.modelRegistry?.getProvider?.(providerId);
		} catch { return; }
		if (!base) return;
		const origStream = base.stream;
		const origSimple = base.streamSimple;
		if (!origStream && !origSimple) return;
		origStreams.set(providerId, { stream: origStream, streamSimple: origSimple });
		nativeWraps.set(providerId, { base, origStream, origSimple });

		function produceOther(ctx: any, mi: ModelRef, context: TranscriptContext, options?: StreamOptions): AssistantMessageEventStream {
			wrapNativeProvider(mi.provider, ctx);
			const provider = ctx?.modelRegistry?.getProvider?.(mi.provider) as any;
			const model = ctx?.modelRegistry?.find?.(mi.provider, mi.id) as Model<Api> | undefined;
			if (!provider || !model) throw new Error(`候选不可用: ${mi.provider}/${mi.id}`);
			const orig = origStreams.get(mi.provider);
			if (orig?.stream) return orig.stream.call(provider, model, context, options);
			if (orig?.streamSimple) return orig.streamSimple.call(provider, model, context, options);
			if (typeof provider.stream === "function") return provider.stream(model, context, options);
			return provider.streamSimple(model, context, options);
		}

		function wrapStream(orig: any) {
			return (model: Model<Api>, context: TranscriptContext, options?: StreamOptions) => {
				const ctx = activeCtx;
				if (!ctx) return orig.call(base, model, context, options);
				return makeStreamForCall(
					ctx,
					model,
					context,
					options,
					(opts) => orig.call(base, model, context, opts ?? options),
					(mi, opts) => produceOther(ctx, mi, context, opts ?? options),
				) as any;
			};
		}

		if (origStream) base.stream = wrapStream(origStream);
		if (origSimple) base.streamSimple = wrapStream(origSimple);

		try {
			pi.registerProvider(base);
		} catch (e) {
			debug(`wrapNativeProvider ${providerId}: registerProvider failed: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	function uninstallHooks(): void {
		for (const [providerId, saved] of nativeWraps) {
			try {
				if (saved.origStream) saved.base.stream = saved.origStream;
				if (saved.origSimple) saved.base.streamSimple = saved.origSimple;
				pi.registerProvider(saved.base);
			} catch (e) {
				debug(`uninstallHooks ${providerId}: restore failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		nativeWraps.clear();
		origStreams.clear();
		for (const [api, providerName] of apiWraps) {
			try {
				const unregister = (pi as any).unregisterProvider;
				if (typeof unregister === "function") unregister.call(pi, providerName);
			} catch (e) {
				debug(`uninstallHooks ${api}: unregister failed: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		apiWraps.clear();
		installedSignature = undefined;
	}

	function installHooks(ctx: any, extraModel?: Model<Api>): void {
		const selected = extraModel ?? ctx?.model;
		const virtualChain = selectedVirtualChain(selected);
		const scopeAll = config.retry.scope === "all";
		if (!virtualChain && !scopeAll) {
			uninstallHooks();
			return;
		}

		const modelsByProvider = new Map<string, Model<Api>[]>();
		const addModel = (m: Model<Api> | undefined) => {
			if (!m || !m.provider || m.provider === VIRTUAL_PROVIDER) return;
			const list = modelsByProvider.get(m.provider) ?? [];
			if (!list.some((x) => x.id === m.id && x.api === m.api)) list.push(m);
			modelsByProvider.set(m.provider, list);
		};

		if (virtualChain) {
			for (const m of resolveModels(ctx, config.chains[virtualChain])) addModel(m);
			if (config.compaction.enabled) {
				for (const m of resolveModels(ctx, config.compaction.models)) addModel(m);
			}
		} else if (scopeAll) {
			if (ctx?.model) addModel(ctx.model);
			if (extraModel) addModel(extraModel);
			try {
				for (const m of ctx?.modelRegistry?.getAll?.() ?? []) addModel(m);
			} catch { /* ignore */ }
			for (const specs of Object.values(config.chains)) {
				for (const m of resolveModels(ctx, specs ?? [])) addModel(m);
			}
		}

		const signature = Array.from(modelsByProvider.entries())
			.map(([provider, list]) => `${provider}:${list.map((m) => `${m.id}/${m.api}`).sort().join(",")}`)
			.sort()
			.join("|");
		if (signature === installedSignature) return;
		uninstallHooks();
		if (!signature) return;

		const rustApis = new Set<string>();
		for (const [providerId, list] of modelsByProvider) {
			let base: any;
			try { base = ctx?.modelRegistry?.getProvider?.(providerId); } catch { /* stale */ }
			if (base && (typeof base.stream === "function" || typeof base.streamSimple === "function")) {
				wrapNativeProvider(providerId, ctx);
				continue;
			}
			for (const m of list) if (m.api) rustApis.add(m.api);
		}
		for (const api of rustApis) wrapApi(api);
		installedSignature = signature;
	}

	// ---- 生命周期（懒挂钩/卸载） ----
	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		installHooks(ctx, ctx.model);
		presenter.attach(ctx);
		presenter.setSelection(ctx.model);
	});

	pi.on("model_select", async (event, ctx) => {
		activeCtx = ctx;
		installHooks(ctx, event.model);
		presenter.attach(ctx);
		presenter.setSelection(event.model);
	});

	pi.on("session_before_switch", () => { uninstallHooks(); presenter.dispose(); });
	pi.on("session_shutdown", () => { uninstallHooks(); presenter.dispose(); });
	pi.on("session_before_fork", () => { presenter.dispose(); });
	pi.on("session_before_compact", () => { presenter.dispose(); });

	// ---- /pi-chains 交互命令：order（调优先级）/ strategy（切策略） ----
	function persistConfigPatch(apply: (raw: any) => void): boolean {
		const path = configFilePath();
		let raw: any = {};
		try {
			if (existsSync(path)) raw = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			raw = {};
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) raw = {};
		apply(raw);
		try {
			writeFileSync(path, JSON.stringify(raw, null, 2) + "\n", "utf8");
			return true;
		} catch (e) {
			debug(`save config failed: ${e instanceof Error ? e.message : String(e)}`);
			return false;
		}
	}

	async function reorderChainInteractive(ctx: any): Promise<void> {
		const ui = ctx?.ui;
		if (!ui || typeof ui.select !== "function") {
			ctx?.ui?.notify?.("pi-chains order 需要交互式 UI", "warning");
			return;
		}
		const chainIds = Object.keys(config.chains).filter((id) => (config.chains[id]?.length ?? 0) > 0);
		if (chainIds.length === 0) {
			ui.notify("pi-chains: 还没有配置虚拟链（chains）", "warning");
			return;
		}
		let chainId = chainIds[0];
		if (chainIds.length > 1) {
			const picked = await ui.select("选择要调整优先级的虚拟链", chainIds);
			if (!picked) return;
			chainId = picked;
		}
		const specs = config.chains[chainId];
		for (;;) {
			const choice = await ui.select(
				`pi-chains/${chainId} 调整优先级（当前: ${specs.join(" → ")}）`,
				[...specs, "完成/退出"],
			);
			if (!choice || choice === "完成/退出") break;
			const idx = specs.indexOf(choice);
			if (idx < 0) continue;
			const action = await ui.select(`对 ${choice} 操作`, ["置顶", "上移一位", "下移一位", "取消"]);
			if (!action || action === "取消") continue;
			if (action === "置顶" && idx > 0) {
				specs.splice(idx, 1);
				specs.unshift(choice);
			} else if (action === "上移一位" && idx > 0) {
				[specs[idx - 1], specs[idx]] = [specs[idx], specs[idx - 1]];
			} else if (action === "下移一位" && idx < specs.length - 1) {
				[specs[idx + 1], specs[idx]] = [specs[idx], specs[idx + 1]];
			}
			const saved = persistConfigPatch((rawCfg) => {
				rawCfg.chains = rawCfg.chains && typeof rawCfg.chains === "object" && !Array.isArray(rawCfg.chains) ? rawCfg.chains : {};
				rawCfg.chains[chainId] = [...specs];
			});
			presenter.setSelection(ctx.model);
			ui.notify(`pi-chains/${chainId} 新顺序: ${specs.join(" → ")}${saved ? "（已保存）" : "（保存失败，仅当前运行生效）"}`, "info");
		}
	}

	async function strategyInteractive(ctx: any): Promise<void> {
		const ui = ctx?.ui;
		if (!ui || typeof ui.select !== "function") {
			ctx?.ui?.notify?.("pi-chains strategy 需要交互式 UI", "warning");
			return;
		}
		const names = Object.keys(SCORING_STRATEGIES) as (keyof typeof SCORING_STRATEGIES)[];
		const options = names.map((name) => `${name} — ${SCORING_STRATEGIES[name].label}：${SCORING_STRATEGIES[name].description}`);
		const choice = await ui.select(`选择评分/选路策略（当前: ${config.scoring.strategy}）`, options);
		if (!choice) return;
		const name = names.find((n) => choice === n || choice.startsWith(`${n} —`) || choice.startsWith(`${n} `));
		if (!name) return;
		const preset = SCORING_STRATEGIES[name];
		const saved = persistConfigPatch((rawCfg) => {
			rawCfg.scoring = {
				...(rawCfg.scoring && typeof rawCfg.scoring === "object" && !Array.isArray(rawCfg.scoring) ? rawCfg.scoring : {}),
				strategy: name,
				...preset.scoring,
			};
		});
		ui.notify(
			`已选择策略 ${name}（${preset.label}）${saved ? "并写入配置" : "（写入配置失败）"}；请 /reload 使策略权重生效（当前运行仍是 ${config.scoring.strategy}）`,
			"info",
		);
	}

	// ---- /pi-chains 命令 ----
	pi.registerCommand("pi-chains", {
		description: "Show pi-chains status（/pi-chains order 调优先级 | /pi-chains strategy 切策略 | /pi-chains reset 清冷却）",
		handler: async (args, ctx) => {
			const raw = String(args ?? "").trim();
			const cmd = raw.toLowerCase();
			if (cmd === "order" || cmd === "priority") {
				await reorderChainInteractive(ctx);
				return;
			}
			if (cmd === "strategy") {
				await strategyInteractive(ctx);
				return;
			}
			if (raw === "reset") {
				let confirmed = true;
				if (typeof ctx.ui?.confirm === "function") {
					confirmed = await ctx.ui.confirm(
						"清空 pi-chains 全局状态？",
						"将清除所有模型冷却/降级与评分样本（跨进程共享状态）",
					);
				}
				if (!confirmed) {
					ctx.ui?.notify?.("pi-chains: 已取消 reset", "info");
					return;
				}
				state.resetAll();
				presenter.update(ctx, { items: [] });
				ctx.ui.notify("pi-chains: 已清除全局模型冷却/降级与评分样本", "info");
				return;
			}
			const lines: string[] = [];
			const chainIds = Object.keys(config.chains).filter((id) => (config.chains[id]?.length ?? 0) > 0);
			lines.push(`pi-chains: ${config.enabled ? "on" : "off"} | retry.scope=${config.retry.scope} | 重试 ${config.retry.maxAttempts} 次 | 首字超时 ${config.ttft.firstTokenTimeoutMs}ms | 冷却 ${config.cooling.cooldownMs}ms | 底部UI: status=${config.showStatus ? "on" : "off"} widget=${config.showWidget ? "on" : "off"}`);
			const preset = SCORING_STRATEGIES[config.scoring.strategy];
			lines.push(`策略: ${config.scoring.strategy}（${preset.label}）— ${preset.description}`);
			lines.push(`评分: ${config.scoring.enabled ? "on" : "off"} | minSamples=${config.scoring.minSamples} window=${config.scoring.window} warmup=${config.scoring.warmup} | 成功率×${config.scoring.successRateWeight} − min(首字秒×${config.scoring.ttftWeight}, ${config.scoring.ttftPenaltyCap}) − 失败率×${config.scoring.failurePenalty}`);
			lines.push(`全局降级: ${config.degrade.enabled ? "on" : "off"} | 窗口 ${Math.round(config.degrade.windowMs / 1000)}s 样本≥${config.degrade.minSamples} 失败率≥${config.degrade.failureRate} 或 连续失败≥${config.degrade.consecutiveFailures} → 冷却 ${Math.round(config.degrade.cooldownMs / 1000)}s | 共享=${config.degrade.persist ? (state.filePath ?? "on") : "off(仅进程内)"}`);
			lines.push(`压缩模型(实验): ${config.compaction.enabled ? "on" : "off"} | 候选=${config.compaction.models.length ? config.compaction.models.join(" → ") : "(空)"} | 失败回落普通链=${config.compaction.fallbackToChain ? "是" : "否"}`);
			lines.push(chainIds.length > 0 ? `虚拟链: ${chainIds.map((id) => `pi-chains/${id}`).join("、")}` : "虚拟链: 未配置（retry.scope=all 时重试对所有模型生效）");
			for (const id of chainIds) {
				lines.push(`  pi-chains/${id}: ${config.chains[id].join(" → ")}`);
				for (const spec of config.chains[id]) {
					const ref = parseModelRef(spec);
					if (!ref) continue;
					const sum = scoring.summary(`${ref.provider}/${ref.id}`);
					if (sum.samples > 0) {
						const score = sum.score !== null ? sum.score.toFixed(1) : "样本不足";
						const avg = sum.avgTtftMs !== null ? `${Math.round(sum.avgTtftMs)}ms` : "-";
						lines.push(`    ${ref.provider}/${ref.id}: 样本${sum.samples} 成功${sum.successes} 均首字${avg} 分${score}`);
					}
				}
			}
			const cooling = health.activeEntries();
			if (cooling.length > 0) {
				for (const [key, entry] of cooling) {
					lines.push(`  ❄ ${key}: 还 ${Math.ceil((entry.until - Date.now()) / 1000)}s${entry.reason ? `（${entry.reason.slice(0, 60)}）` : ""}`);
				}
			} else {
				lines.push("冷却中: 无");
			}
			const lastFailure = executor.getLastFailure();
			if (lastFailure) lines.push(`上次失败: ${lastFailure.slice(0, 300)}`);
			lines.push(`本会话: 尝试 ${stats.attempts}，重试 ${stats.retried}，救回 ${stats.recovered}，切模型 ${stats.failedOver}，备用成功 ${stats.switched}，放弃 ${stats.gaveUp}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	debug("pi-chains loaded");
}
