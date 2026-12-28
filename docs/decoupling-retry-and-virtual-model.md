# 重试与虚拟模型解耦 —— 最终方向（2026-12-28）

> 桌面同文：`/home/a1/桌面/重试与虚拟模型解耦_2026-12-28.md`

## 一句话

**重试是通用的单模型请求能力；虚拟模型是用户自愿配置的回退链。两者正交，只在请求执行时组合。**

- 重试层不知道虚拟模型、链、冷却、切模型
- 虚拟模型层不实现重试循环，只决定“选谁/换不换/冷却谁”
- 物理模型直选：只有重试，不自动切模型、不冷却、无链
- 虚拟模型 `pi-chains/<chain>`：官方负责虚拟模型选择与显示；我们负责链策略（粘性、冷却、重试耗尽切下一个）

## 分层

```
请求
├─ 物理模型直选 ──▶ [重试层] ──▶ 同一模型试 N 次 ──▶ 成/败
│                    （无虚拟模型、无链、无冷却）
│
└─ 虚拟模型 pi-chains/<chain> ──▶ [虚拟模型层：链 + 冷却 + 选路]
                                  │
                                  └─ 对链上每个候选调用 [重试层]
                                       （重试层不知道自己在链里）
```

## 1. 重试层（`lib/retry.ts`，独立）

输入：单个模型、produce、`retry` / `ttft` 配置。
职责：

- 同模型内 attempt 循环（`maxAttempts`，默认 3）+ 指数退避
- 首字看门狗（`firstTokenTimeoutMs`，默认 20s）；**首字到达立即停表**；空响应重试
- 精简失败分类：429/408/5xx/网络/超时/空响应可重试；401/403/400/404/abort/unknown 不重试
- 已产出内容后出错 → `committed`，不重放
- 用户 abort → `aborted`，立即停

输出：`success | exhausted | committed | nonRetryable | aborted`（含 attempts/error/httpStatus/kind）。

**不依赖**：虚拟模型、`route()`、链顺序、冷却表、呈现层链 widget。
计数：`attempts` / `retried` 由重试层记；`recovered` / `failedOver` / `switched` / `gaveUp` 由上层组合层记。

## 2. 虚拟模型层

- 配置 `chains.<id>` 就是虚拟模型 `pi-chains/<id>` 背后的候选链（链 = 虚拟模型）
- `route(request, ctx)` 只管“本轮从链上哪个物理模型开始”：
  - `previous` 在链上且健康 → 粘住（保 prompt cache）
  - `reason === "retry"` 且 `failed.model` → 从下一个健康候选开始
  - 否则链上第一个健康候选；全冷却时仍试第一个（避免死锁）
- 请求执行时（选中虚拟模型才有）：
  - 遍历链上候选；每个候选调用重试层
  - 候选重试耗尽 → 记 cooling（`health`）→ 下一个候选从第 1 次重新试
  - 成功 → 清该模型冷却；失败原因聚合返回
  - 只有虚拟模型链才会记录 cooling / 切换；物理模型直选不记 cooling
- 切模型只发生在用户配置的链内；链长度 1 = 不切；没有任何“链外自动选择”

## 3. 呈现层

- 通用：底部一行 status + `/pi-chains` 查看 + `/pi-chains reset` 清冷却
- 虚拟模型：额外显示该链的 widget 明细（每个候选状态/尝试次数/冷却剩余）
- 物理模型直选：仅重试时显示状态，不显示链概念；不做冷却
- 所有 UI 调用 try/catch，stale ctx 静默放弃

## 4. 配置（5 节）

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

- `retry` / `ttft`：全局重试能力，独立于 `chains`
- `chains` / `cooling`：只属于虚拟模型链；不配链/不选虚拟模型则不生效

## 5. 明确不要

- 劫持/自动改变用户模型选择；链外自动切模型
- 动态评分、迟滞换模、priority 分层
- 三态熔断、半开探测、错误率阈值
- 主动探测/prewarm、重复/退化检测、健康持久化
- 通道池/权重/round-robin/least-busy/latency-based 选择
- 硬限额关键词特殊处理、流式 idle 超时（先不做）
- 多套冷却/熔断机制
- pi-notify、allow/deny 名单、matchStatus/matchText、precondition 限量重试、maxTotalWaitMs、attemptMax 动态收紧

## 6. 实现改造

1. 从 `lib/executor.ts` 抽出 `lib/retry.ts`：`tryModel` 单模型重试核心，去掉虚拟/链/冷却依赖
2. `lib/executor.ts` 只做组合：
   - 虚拟模型：`chainId` 存在 → 链循环调用重试核心 + cooling/切换 + 链 widget
   - 物理模型直选：`chainId` 不存在 → 只调用重试核心一次，不 cooling、不切换
3. 接入层不再用 `routeChainBySession`：链 id 直接来自官方选择态 `ctx.model`（`provider === "pi-chains"` 且 `chains[id]` 存在）
4. 请求流钩子对所有模型生效（重试是通用能力）：
   - 选中虚拟模型 → 走链组合
   - 选物理模型 → 只走同模型重试
   - 路径适配：pi-rust 用 `registerProvider(api, { streamSimple })` 覆盖 API 流 + 内置 `streamSimpleXxx` 直通；JS pi 包装 provider 对象
5. 更新测试（全部假测）：
   - 重试核心单测（从 executor 测试迁移）
   - 物理模型直选：重试成功、不 cooling、不切链
   - 虚拟模型：重试耗尽 cooling 切下一个、粘性、冷却跳过
   - E2E：真 pi-rust + 本地 mock 供应商；虚拟链两种场景 + 物理直选场景
6. 更新 README；不加载插件、不真调模型

## 7. 当前状态

- 仓库 `/mnt/shared/pi-chains`，本文件写入时 main HEAD `6f37f73`（docs 推送因网络暂未完成）
- 用户配置 `~/.pi/pi-chains.json` 已是新格式：`chains.auto = ["cpa/sensenova-6.9-flash", "cpa/glm-5.3-flash"]`
- 插件未加载（extensions 目录无软链）
