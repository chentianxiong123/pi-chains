# 重试与虚拟模型解耦 —— 最终方向（2026-12-28，含动态评分）

> 桌面同文：`/home/a1/桌面/重试与虚拟模型解耦_2026-12-28.md`

## 一句话

**重试是通用的单模型请求能力；虚拟模型是用户自愿配置的回退链 + 动态评分选路。两者正交，只在请求执行时组合。**

- 重试层不知道虚拟模型、链、动态评分、冷却、切模型
- 虚拟模型层不实现重试循环，只决定“选谁/换不换/冷却谁”
- 物理模型直选（默认 `retry.scope="virtual"`）：**插件不挂请求钩子**，完全走 pi 原生流 + pi 内置 retry（零额外开销）
- 虚拟模型 `pi-chains/<chain>`：官方负责虚拟模型选择与显示；才安装请求钩子，我们负责链策略（动态评分选最快、能力硬过滤、冷却、重试耗尽切下一个）
- `retry.scope="all"` 可选：物理模型也走插件重试（需自行关内置 retry）
- **虚拟模型是为了速度选路，不是为缓存锁死模型**：不保留 previous 粘性，样本积累后每轮按分数选最快/最稳的候选；链顺序只用于冷启动预热采样与同分兜底

## 分层

```
请求
├─ 物理模型直选 ──▶ pi 原生流 + pi 内置 retry（插件不拦截）
│                    （scope=all 时才走 [重试层] 同一模型重试）
│
└─ 虚拟模型 pi-chains/<chain> ──▶ [虚拟模型层：能力过滤 + 动态评分 + 冷却 + 选路]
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
- 成功结果带 `ttftMs`（该次成功 attempt 从发出到首个内容 token 的耗时），供虚拟模型层记分

输出：`success | exhausted | committed | nonRetryable | aborted`。
**不依赖**：虚拟模型、`route()`、链顺序、评分表、冷却表、呈现层链 widget。
计数：`attempts` / `retried` 由重试层记；`recovered` / `failedOver` / `switched` / `gaveUp` 由上层组合层记。

## 2. 虚拟模型层

- 配置 `chains.<id>` 就是虚拟模型 `pi-chains/<id>` 背后的候选链（链 = 虚拟模型）
- `route(request, ctx)` 决定本轮从链上哪个物理模型开始：
  - **能力硬过滤**：当前请求带图片 → 只保留 `model.input` 包含 `"image"` 的候选；没有候选支持则明确报错，不静默降级。
    thinking 档位不硬过滤（pi 会把虚拟 thinkingLevel clamp 到物理模型能力）。
  - **重试**：`reason === "retry"` 且带 `failed.model` → 尽量排除 failed 模型，从其它候选选。
  - **健康**：跳过 cooling 中的候选；全冷却时仍从可用候选里选（避免死锁）。
  - **实验性压缩模型**（`compaction`，默认关）：`reason="direct"`（官方含压缩摘要与扩展直接调用）优先从 `compaction.models` 按能力/健康/评分选；失败/不可用按 `fallbackToChain` 回落普通链
  - **策略预设**（`scoring.strategy`）：`cache-first`（previous 健康就粘住保缓存，否则动态评分）/ `fastest` / `balanced` / `reliable` / `chain`（严格链顺序）；权重/窗口/预热可显式覆盖预设
  - **动态评分**：
    - 每个候选维护滑动窗口样本（`scoring.window`，默认 20）：成功记 `{ok:true, ttftMs}`，耗尽失败记 `{ok:false}`；
    - 样本不足 `scoring.minSamples`（默认 3）时按 `scoring.warmup` 预热：
      `least-samples`（默认，优先样本最少者，均匀采样）/ `chain`（按链顺序补满）/ `off`（不探索冷候选）；
    - 样本够了按可配公式评分：
      `score = 成功率 × successRateWeight − min(平均首字秒 × ttftWeight, ttftPenaltyCap) − 失败率 × failurePenalty`
      默认 100 / 10 / 50 / 0；选分数最高者，同分保持链顺序；
    - 不保留 previous 粘性（虚拟模型为速度，接受换模型丢缓存）。
- 请求执行时（选中虚拟模型才有）：
  - 遍历链上候选；每个候选调用重试层
  - 成功 → 清该模型冷却 + 记录成功首字样本
  - 候选重试耗尽 → 记 cooling + 记录失败样本 → 下一个候选从第 1 次重新试
  - 仅虚拟模型链记录冷却/评分/切换；物理模型直选不评分不冷却不切换
- 切模型只发生在用户配置的链内；链长度 1 = 不切；没有任何“链外自动选择”

## 2.5 全局模型健康/降级（类似网关，跨进程共享）

- `provider/model` 的样本/连续失败/冷却到期时间存共享文件（默认 `~/.pi/pi-chains-state.json`，`PI_CHAINS_STATE` 可覆盖，`degrade.persist=false` 则仅进程内）
- 多个 pi 进程/终端、pi-web 会话、SDK 会话共享同一份账本：
  - pi-web 源码虽在同一 Node 进程内跑多个会话（`createAgentSessionFromServices`），但每个会话独立 `ExtensionRunner`/factory，闭包状态不共享
  - pi-cpui/CLI 每个 tab/进程各自 `pi --mode rpc`/独立进程
  - SDK 可能同进程或子进程，均不可靠依赖内存单例
- 时间窗降级规则：`windowMs` 内样本 ≥ `minSamples` 且（失败率 ≥ `failureRate` 或 连续失败 ≥ `consecutiveFailures`）→ 全局冷却 `degrade.cooldownMs`，所有虚拟链跳过该模型
- 成功一次清冷却/连续失败；冷却到期回候选池但失败样本仍留窗口、分数低
- 写：锁文件 + 读最新文件合并 + 临时文件 rename；锁超时/失败 fail-open；读：内存缓存 + 文件变化刷新
- 只有虚拟链请求产生/使用全局状态；物理模型直选不参与

## 3. 呈现层

- 默认 `showWidget=false`：底部只留一行 status（pi-web 常驻 widget 会占高度挤压；TUI widget 也会占行）；完整链明细用 `/pi-chains`
- 交互命令：`/pi-chains order`（select 调整链优先级并写回配置）、`/pi-chains strategy`（select 切策略预设写配置后 `/reload`）
- `/pi-chains reset` 清冷却/降级/评分样本
- 虚拟模型：额外显示该链的 widget 明细（每个候选状态/尝试次数/冷却剩余）
- `/pi-chains` 输出每个候选的样本数、成功数、平均首字、分数
- 物理模型直选：正常请求不显示链概念/widget；仅重试时显示重试状态

## 4. 配置（6 节）

```json
{
  "enabled": true,
  "showStatus": true,
  "chains": { "auto": ["provider/model-a", "provider/model-b"] },
  "retry": {
    "scope": "virtual",
    "maxAttempts": 3,
    "backoff": { "baseDelayMs": 3000, "maxDelayMs": 60000, "multiplier": 2, "jitter": 0.1 },
    "retryStatus": [], "fatalStatus": [], "retryKeywords": [], "fatalKeywords": []
  },
  "ttft": { "firstTokenTimeoutMs": 20000 },
  "cooling": { "cooldownMs": 120000 },
  "compaction": {
    "enabled": false, "models": [], "fallbackToChain": true
  },
  "degrade": {
    "enabled": true, "persist": true, "statePath": "~/.pi/pi-chains-state.json",
    "windowMs": 600000, "minSamples": 3, "failureRate": 0.5,
    "consecutiveFailures": 3, "cooldownMs": 120000
  },
  "scoring": {
    "enabled": true, "minSamples": 3, "window": 20, "warmup": "least-samples",
    "successRateWeight": 100, "ttftWeight": 10, "ttftPenaltyCap": 50, "failurePenalty": 0
  }
}
```

- `retry.scope`：默认 `virtual` 只拦截虚拟模型；`all` 物理模型也走插件重试
- `retry` / `ttft`：重试能力，独立于 `chains`；`retry` 还可配 `retryStatus/fatalStatus/retryKeywords/fatalKeywords` 改分类规则
- `chains` / `cooling` / `scoring` / `degrade`：只属于虚拟模型链（`degrade` 状态跨进程共享）
- `scoring` 全参数可配：`enabled/minSamples/window/warmup/successRateWeight/ttftWeight/ttftPenaltyCap/failurePenalty`
- 评分样本与冷却只在内存，重启清空；`/pi-chains reset` 手动清

## 5. 明确不要

- 劫持/自动改变用户模型选择；链外自动切模型
- 迟滞换模、priority 分层复杂状态机（当前只做轻量动态评分）
- 三态熔断、半开探测、错误率阈值
- 主动探测/prewarm 打真实上游、重复/退化检测
- 通道池/权重/round-robin/least-busy/latency-based 通道选择
- 硬限额关键词特殊处理、流式 idle 超时（先不做）
- 多套冷却/熔断机制；桌面通知（pi-notify）
- 物理模型默认被插件拦截（默认 retry.scope=virtual；仅虚拟模型安装钩子）

## 6. 实现状态

1. `lib/retry.ts`：独立单模型重试核心（无虚拟/链/评分/冷却依赖）
2. `lib/score.ts`：虚拟模型动态评分 ScoreBoard（窗口/预热/公式/reset）
3. `lib/state.ts`：跨进程共享状态（文件锁/原子写/TTL/失败率与连续失败降级/内存缓存），虚拟链成功/失败合并为一次锁写
4. `lib/chains.ts`：能力硬过滤 + 动态评分选路 + 全局冷却/retry 排除
5. `lib/executor.ts`：组合重试核心；虚拟模型链记分/冷却/切候选；物理直选只重试；虚拟链终局失败通用不可重试错误（详情 `/pi-chains`）
6. `extensions/pi-chains.ts`：官方 `registerVirtualModel`；链 id 来自官方选择态 `ctx.model`；**懒挂钩**（只有虚拟模型才安装，切物理/退出卸载恢复原生流）；`/pi-chains` 显示评分/全局降级
7. 测试（全部假测）：110 项全绿（含压缩模型/底部UI降级/交互命令）（含策略预设/懒挂钩/配置校验/跨进程状态/场景模拟/E2E），含跨进程状态文件子进程测试/动态评分/能力过滤/10 个实践场景模拟/物理直选 E2E

## 7. 当前环境状态

- 仓库 `/mnt/shared/pi-chains`（GitHub `chentianxiong123/pi-chains`）
- 用户配置 `~/.pi/pi-chains.json`：`chains.auto = ["cpa/sensenova-6.9-flash", "cpa/glm-5.3-flash"]`，`scoring` 默认 on
- 插件未加载（extensions 目录无软链）
