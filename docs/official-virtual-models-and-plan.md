# pi 官方虚拟模型功能 × pi-chains 计划（2026-12-28）

> 更新：待拍板项已定——**重试与虚拟模型解耦**（重试是通用单模型能力；虚拟模型是用户自愿配置的链）。详见项目 `docs/decoupling-retry-and-virtual-model.md` / 桌面《重试与虚拟模型解耦_2026-12-28.md》。

> 双份记录：本文件位于项目 `docs/`；桌面同文在 `/home/a1/桌面/pi官方虚拟模型功能与pi-chains计划_2026-12-28.md`。

## 一、结论先行

- **pi 官方（1.10+）已经提供“虚拟模型”机制**：`pi.registerVirtualModel()`，虚拟模型出现在 `/model`、`--model`、settings 里；每次请求前调 `route(request, ctx)` 返回真实物理模型。
- **官方不自带轮换/回退/冷却策略**。策略（动态评分选最快、能力过滤、失败冷却与切下一个、重试几次）由扩展的 `route()` 与请求层逻辑决定。
- 当前实际运行环境是 **pi-rust 0.13.11**（`/home/a1/.local/bin/pi`，不是 pi-web 内置的 JS pi 1.10）。pi-rust 是 pi 的 Rust 移植，**同样支持 `registerVirtualModel` + `route()`**（E2E 已实测到 `route pi-chains/auto (user) -> fake/primary`）。
- 因此 pi-chains 的方向定为：**虚拟模型机制复用官方；重试/冷却/兜底策略自己写**。

## 二、官方虚拟模型是什么

pi 官方文档：`@earendil-works/pi-coding-agent` `docs/virtual-models.md`（1.10.0）。

虚拟模型是“在 `/model` 里可选、但没有真实 API 的模型条目”。用户选它，pi 不直接请求厂商，而是每次发请求前调用扩展注册的 `route()`，由它返回一个真实的物理模型（provider + model + thinkingLevel），pi 再把请求发给该物理模型。

```ts
pi.registerVirtualModel({
  provider: "pi-chains",          // 任意 provider id（可以不存在物理 provider）
  id: "auto",                  // 虚拟模型 id
  name: "pi-chains auto",
  thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
  input: ["text", "image"],
  route(request, ctx) {
    // request.reason: "user" | "continuation" | "retry" | "direct"
    // request.previous: 最近一次成功回复的物理模型 + thinkingLevel
    // request.failed:   retry 时失败请求的物理模型 + AssistantMessage（含 stopReason/errorMessage）
    // request.state:    上次 route 返回并保存在 session 分支上的状态（fork/compact 保留）
    // request.messages / request.signal
    return { model: 物理 Model, thinkingLevel: request.thinkingLevel, state? };
  },
});
```

### 官方负责的部分

1. 虚拟模型注册、出现在 `/model`、`--model provider/id`、scoped models、settings
2. 每次请求前调度 `route()`；`route()` 抛错或返回无凭证模型 → 请求以错误结束
3. 区分“选择（selection）”和“派发（dispatch）”：
   - 选择：`model_change`、`ctx.model`、`/model` 显示虚拟模型名
   - 派发：assistant 消息记录实际物理模型（provider/api/model/thinkingLevel）
4. 上下文窗口、自动压缩按“实际产出该回复的物理模型”算
5. **内置 footer 显示**：选中虚拟模型且已有路由结果时，右侧显示 `虚拟模型 → routed.model.id`（JS pi 源码 `modes/interactive/components/footer.js`，读 `session.routedModel`）；pi-rust 文档也暴露 `routedModel`
6. 自动重试（built-in）再次进入 `route()` 时，`reason === "retry"` 且带 `failed`，路由可据此换模型

### 官方不负责的部分

- 不会自动轮换模型；不会因为失败/配额/卡住而自己切换
- 不提供请求层重试（TTFT 看门狗、单模型内重试、耗尽冷却）
- 不给链状态 UI（只给 footer 的虚拟→物理箭头）
- 不能在一个正在流式的请求中途换模型（`route()` 只在请求开始前跑）

## 三、pi-rust 0.13.11 的适配要点（实测）

- `pi.registerVirtualModel`、`route()` 在 pi-rust 里可用（本地 E2E 用真 pi-rust + 127.0.0.1 mock 供应商验证过）。
- **差异**：pi-rust 的 `ctx.modelRegistry.getProvider(id)` 只返回 `{ id, name, auth }`，没有 `stream/streamSimple`；旧插件“直接改 provider 对象上的 stream”在 pi-rust 里**收不到请求**。
- pi-rust 正确接法：`pi.registerProvider(apiProviderName, { api, streamSimple })` 覆盖对应 API 的流实现；内部调用 `@earendil-works/pi-ai` 的内置 `streamSimpleXxx`（如 `streamSimpleOpenAICompletions`）直通 Rust 内置实现，避免递归。只拦截配置链涉及的 provider，其余模型调用内置流。
- JS pi 1.10 则保留直接包装 provider 对象的路径。
- 两个运行时共用同一套 executor / health / presenter / classify。

## 四、pi-chains 功能清单（当前 `b9c0179` 已实现）

| # | 功能 | 归属 | 说明 |
|---|---|---|---|
| 1 | 虚拟模型回退链 | 官方机制 + 我们策略 | `registerVirtualModel` 注册 `pi-chains/<chain>`；`route()` 做能力过滤、动态评分与健康选择 |
| 2 | 单模型内自管重试 | 我们 | attempt 循环 + 退避，不依赖 pi 内置 retry |
| 3 | 首字看门狗 | 我们 | N 秒无首字 abort 重试；首个内容 token 到达立即停表；空响应重试 |
| 4 | 失败冷却 + 链内兜底 | 我们 | 重试耗尽 → cooling → 切链下一个重新试；产出内容不重放；用户 abort 全停 |
| 5 | 呈现与运维 | 我们 | 底部一行 status + 可展开链 widget + `/pi-chains` 查状态 + `/pi-chains reset` 清冷却 |
| — | pi-rust / JS pi 双运行时接入 | 适配层，不是独立功能 | pi-rust 按 API 覆盖 streamSimple；JS pi 包装 provider 对象 |

已砍：三态熔断器、独立冷却表、pi-notify、虚拟模型舰队（多虚拟路由）、allowlist/denylist、matchStatus/matchText、precondition 限量重试、`maxTotalWaitMs`、动态 `attemptMax`。

## 五、下一步简化计划（待拍板后动手）

核心目标：**更彻底地依赖官方虚拟模型，减少自定义胶水**。

1. **只拦虚拟模型请求**：只有当前选中 `pi-chains/<chain>` 时才进入重试/冷却/兜底；选物理模型或其它 provider 一律直通官方行为，不做任何包装干扰。
2. **删掉 `routeChainBySession` 自定义映射**：请求包装层直接从官方选择态 `ctx.model` 得到 chain id，再查 `config.chains[chainId]`。
3. **`route()` 只管“本轮从链上哪个模型开始”**：
   - 动态评分：样本够了选成功率高、平均首字快的候选（不保留 previous 粘性，虚拟模型为速度选路）；样本不足按链顺序预热
   - `retry`：从 `failed.model` 的下一个健康候选开始
   - 否则：链上第一个健康候选；全冷却则仍用第一个（避免死锁）
   - 请求内重试、耗尽切下一个仍由 executor 做（官方 route 无法中途切流）
4. **精简接入层**：保留 pi-rust / JS pi 两条路径，且都先判断是否选中虚拟模型。
5. **内置 retry 配合**：建议 `~/.pi/agent/settings.json` 的 `retry.enabled=false`，由 pi-chains 独占请求层重试，避免插件终局失败后内置 retry 再整轮重跑。
6. 更新单测/E2E（全部假测，不真调模型）、README、配置说明；不加载插件、不真测。

### 配置面（计划保留）

```json
{
  "enabled": true,
  "showStatus": true,
  "chains": { "auto": ["provider/model-a", "provider/model-b"] },
  "retry": { "maxAttempts": 3, "backoff": { "baseDelayMs": 3000, "maxDelayMs": 60000, "multiplier": 2, "jitter": 0.1 } },
  "ttft": { "firstTokenTimeoutMs": 20000 },
  "cooling": { "cooldownMs": 120000 }
}
```

### 待拍板

1. 只拦虚拟模型请求（推荐），还是物理模型直选也拦？
2. 链保留多命名链（推荐，`auto`/`coding`…），还是只留单条 `auto`？
3. 可视化保留“一行 status + widget 明细”（推荐），还是只看 `/pi-chains`？

## 六、当前环境状态

- 仓库：`/mnt/shared/pi-chains`，main HEAD `b9c0179`（已推 GitHub `chentianxiong123/pi-chains`）
- 测试：54 项全绿（单测 + 真 pi-rust 进程 + 本地 mock 供应商 E2E，无真实 LLM）
- 插件**未加载**：`~/.pi/agent/extensions/` 没有 `pi-chains` 软链
- 用户配置 `~/.pi/pi-chains.json` 已迁移到新格式：
  - `chains.auto = ["cpa/sensenova-6.9-flash", "cpa/glm-5.3-flash"]`
  - `retry.maxAttempts=3`，`ttft.firstTokenTimeoutMs=20000`，`cooling.cooldownMs=120000`
- 真测前需：建软链 → `/reload` → `/model` 选 `pi-chains/auto`；并建议关掉 `~/.pi/agent/settings.json` 的 `retry.enabled`
