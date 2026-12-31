# pi-chains

> 单插件 **pi-chains**：独立的重试层 + 用户自愿配置的虚拟模型回退链（动态评分选最快候选 + 失败冷却/回退）。两者解耦：
> 默认 `retry.scope="virtual"`：**只有选中虚拟模型时才挂请求钩子**（重试/链/评分/全局降级）；物理模型直选完全走 pi 原生流 + pi 内置 retry，插件不拦截（零额外开销）。`retry.scope="all"` 可改成物理模型也走插件重试。
> 不注入消息、不依赖 pi 内置 retry、不透传失败候选的输出；内容一旦产出绝不重放。

## 它做什么

在 `~/.pi/pi-chains.json` 里配若干条回退链，每条链注册成一个**虚拟模型** `pi-chains/<chain>`（链 = 虚拟模型）：

- **虚拟模型**：`/model` 里可选 `pi-chains/auto`，pi 每次请求前调 `route()` 选一个真实物理模型；内置 footer 会显示 `auto → 实际物理模型`。
- **动态评分选路**：虚拟模型链会按真实请求结果给候选打分（成功率先行，首字延迟扣分），链顺序只用于冷启动预热采样/同分；样本够了自动选最快/最稳的候选（虚拟模型为了速度，不为了缓存锁死模型）。
- **单模型内重试**：自己跑 attempt 循环，指数退避；默认最多 3 次。**首字看门狗**（默认 20s）在首个 token 到达时立即停表；空响应也重试。
- **冷却**：该模型重试耗尽 → 进入 cooling（默认 120s），切到链上下一个模型，从第 1 次重新试。冷却到期自动恢复，成功一次提前清除。
- **能力硬过滤**：当前请求带图片 → 只选声明支持 `image` 的候选；没有候选支持则明确报错，不静默降级（thinking 档位不硬过滤，pi 会 clamp 到物理模型能力）。
- **不重放**：已产出内容后出错直接上交错误；用户 abort 立刻停，不冷却、不切模型。
- **呈现**：底部一行 `setStatus`（虚拟链 → 当前物理模型 + 重试/冷却）；
  可展开 `setWidget` 明细（pi-web 在底部状态区，官方 TUI 在编辑器上方）。
- **`/pi-chains`**：查看链/冷却/会话统计；`/pi-chains reset` 清除冷却。

> 和 pi 内置 retry 的关系：插件在请求层自管重试；**建议在 `~/.pi/agent/settings.json` 把 `retry.enabled` 设为 `false`**，避免插件终局失败后内置 retry 再整轮重跑一遍。

## AI 配置说明书（Skill）

项目内置了给 AI 助手看的完整配置/排障手册：

- `skills/pi-chains/SKILL.md`（`pi.skills` 已声明；在 pi 中可用 `/skill:pi-chains` 加载）
- 内容覆盖：虚拟模型链配置、5 套策略预设与优先级关系、重试/首字看门狗/冷却分类、跨进程全局降级、实验性压缩模型、`/pi-chains` 交互命令、安装加载、排障清单、禁止事项

## 安装

```bash
pi install git:github.com/chentianxiong123/pi-chains
```

本地调试：symlink 到 `~/.pi/agent/extensions/`，或 `pi -e ./pi-chains`。

## 配置 `~/.pi/pi-chains.json`

```json
{
  "enabled": true,
  "showStatus": true,
  "showWidget": false,
  "chains": {
    "auto": ["cpa/sensenova-6.9-flash", "cpa/glm-5.3-flash"]
  },
  "retry": {
    "scope": "virtual",
    "maxAttempts": 3,
    "backoff": { "baseDelayMs": 3000, "maxDelayMs": 60000, "multiplier": 2, "jitter": 0.1 },
    "retryStatus": [],
    "fatalStatus": [],
    "retryKeywords": [],
    "fatalKeywords": []
  },
  "ttft": { "firstTokenTimeoutMs": 20000 },
  "cooling": { "cooldownMs": 120000 },
  "compaction": {
    "enabled": false,
    "models": [],
    "fallbackToChain": true
  },
  "degrade": {
    "enabled": true,
    "persist": true,
    "statePath": "~/.pi/pi-chains-state.json",
    "windowMs": 600000,
    "minSamples": 3,
    "failureRate": 0.5,
    "consecutiveFailures": 3,
    "cooldownMs": 120000
  },
  "scoring": {
    "strategy": "cache-first",
    "enabled": true,
    "minSamples": 3,
    "window": 20,
    "warmup": "least-samples",
    "successRateWeight": 100,
    "ttftWeight": 10,
    "ttftPenaltyCap": 50,
    "failurePenalty": 0
  }
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件总开关 |
| `showStatus` | `true` | 是否显示底部一行状态/非 UI stderr 提示 |
| `showWidget` | `false` | 是否显示常驻链 widget（底部面板会占高度挤压布局；默认关，详情用 `/pi-chains`） |
| `chains` | `{}` | 虚拟模型 id → 候选链 `["provider/model", ...]`；每条注册成虚拟模型 `pi-chains/<id>`。留空则不注册虚拟模型；重试仍对所有模型生效 |
| `retry.scope` | `virtual` | `virtual`: 只选中虚拟模型时拦截（物理模型走 pi 内置 retry）；`all`: 物理模型也走插件重试（建议关内置 retry） |
| `retry.maxAttempts` | `3` | **每个模型内**最大尝试次数（含首次） |
| `retry.backoff` | 3000/60000/2/0.1 | 基础延迟 / 上限 / 指数倍数 / 抖动 |
| `ttft.firstTokenTimeoutMs` | `20000` | 首字看门狗毫秒；`0` 关闭。首字到达即停表 |
| `cooling.cooldownMs` | `120000` | 模型失败后冷却毫秒；`0` 不冷却 |
| `retry.retryStatus` | `[]` | 额外可重试 HTTP 状态码（并集到内置 408/429/5xx） |
| `retry.fatalStatus` | `[]` | 额外致命 HTTP 状态码（最高优先级，覆盖可重试判断） |
| `retry.retryKeywords` | `[]` | 额外可重试文本关键词 |
| `retry.fatalKeywords` | `[]` | 额外致命文本关键词（优先级最高） |
| `compaction.enabled` | `false` | 实验性：专用压缩模型（`route(reason="direct")` 时尝试专用候选） |
| `compaction.models` | `[]` | 专用压缩候选 `["provider/model", ...]`；空=不启用；注意候选 contextWindow 要装得下待压缩会话 |
| `compaction.fallbackToChain` | `true` | 压缩候选不可用/不满足条件时回落普通虚拟链；`false` 则明确报错 |
| `degrade.enabled` | `true` | 是否启用全局失败降级（跨虚拟链/跨进程） |
| `degrade.persist` | `true` | 状态写共享文件（跨 pi 进程/会话全局）；`false` 仅当前进程内存 |
| `degrade.statePath` | `~/.pi/pi-chains-state.json` | 共享状态文件路径（`PI_CHAINS_STATE` 可覆盖） |
| `degrade.windowMs` | `600000` | 降级判断时间窗 |
| `degrade.minSamples` | `3` | 时间窗内最少样本数 |
| `degrade.failureRate` | `0.5` | 失败率阈值（0..1） |
| `degrade.consecutiveFailures` | `3` | 连续失败阈值 |
| `degrade.cooldownMs` | `120000` | 全局降级/冷却时长 |
| `scoring.enabled` | `true` | 虚拟模型链是否启用动态评分选路（物理模型直选不受影响） |
| `scoring.minSamples` | `3` | 候选样本达到此数才按分数选；不足时按 `warmup` 采样 |
| `scoring.window` | `20` | 每个候选的滑动窗口样本数 |
| `scoring.warmup` | `least-samples` | 冷启动预热策略：`least-samples` 均匀采样 / `chain` 按链顺序补满 / `off` 不探索冷候选 |
| `scoring.successRateWeight` | `100` | 成功率满分权重 |
| `scoring.ttftWeight` | `10` | 平均首字每秒扣多少分 |
| `scoring.ttftPenaltyCap` | `50` | 首字延迟最多扣多少分 |
| `scoring.failurePenalty` | `0` | 失败率（0..1）额外扣分（100% 失败率时扣多少） |

评分公式（全部系数可配）：
`score = 成功率 × successRateWeight − min(平均首字秒 × ttftWeight, ttftPenaltyCap) − 失败率 × failurePenalty`
同分保持链顺序。`/pi-chains reset` 会清空冷却和评分样本。所有评分/重试/看门狗/冷却参数都在配置里，没有写死在代码里的算法常数（只有公式结构固定：成功率优先、首字延迟扣分、失败惩罚）。

### 评分/选路策略预设（`scoring.strategy`，开箱即用）

| strategy | 名称 | 行为 |
|---|---|---|
| `cache-first`（默认） | 缓存优先 | 上一成功模型健康就粘住（保 prompt cache）；冷却/重试失败才回落到动态评分选最快。预设权重同均衡 |
| `fastest` | 纯速度 | 不粘缓存，动态评分重 TTFT（成功率权重 30 / TTFT 权重 30 / 上限 100 / 失败惩罚 30，minSamples 2，window 15） |
| `balanced` | 均衡 | 不粘缓存，成功率 + 首字延迟均衡（默认 100/10/50/0，minSamples 3，window 20） |
| `reliable` | 稳定优先 | 不粘缓存，重成功率/失败惩罚、轻速度（150/5/30/100，minSamples 5，window 30） |
| `chain` | 严格链顺序 | 完全按配置的候选项顺序（仅跳过冷却/能力不符候选），不做动态评分 |

> 预设只提供一组默认参数；配置里显式写出的 `scoring.*` 字段会覆盖预设（`loadConfig` 先应用预设基线再做 deep merge）。`/pi-chains` 会显示当前 strategy 及实际权重。

环境变量：`PI_CHAINS_CONFIG`（覆盖配置文件路径）、`PI_CHAINS_STATE`（覆盖全局状态文件路径）、`PI_CHAINS_DEBUG`（stderr 调试日志）。

### 交互命令（`/pi-chains`）

| 命令 | 作用 |
|---|---|
| `/pi-chains` | 查看状态（链/评分/冷却/全局降级/压缩模型/上次失败/会话统计） |
| `/pi-chains order`（别名 `priority`） | 弹出 `select` 选择框调整虚拟链候选优先级（置顶/上移/下移），实时生效并写回配置 |
| `/pi-chains strategy` | 弹出 `select` 选择策略预设（cache-first/fastest/balanced/reliable/chain），写回配置后 `/reload` 生效 |
| `/pi-chains reset` | 清空全局冷却/降级与评分样本 |

> pi-web 底部 widget 是纯文本面板、不能承载按钮/选择；交互统一走 `/pi-chains` 弹窗，不占常驻高度。默认 `showWidget=false` 只保留底部一行 status。

## 全局降级（类似网关，跨进程共享）

- 模型健康/评分/降级状态按 `provider/model` 存在共享文件（默认 `~/.pi/pi-chains-state.json`），多个 pi 进程/终端/pi-web 会话/SDK 会话读写同一份
- 任一虚拟链请求结果写回全局账本：成功记首字样本；重试耗尽记失败样本
- 某模型在 `degrade.windowMs` 时间窗内样本 ≥ `minSamples`，且失败率 ≥ `failureRate` **或** 连续失败 ≥ `consecutiveFailures` → 全局降级（冷却 `cooldownMs`），**所有虚拟链**同时跳过它；只有全冷却时才兜底试第一个
- 成功一次清除冷却与连续失败；冷却到期后回到候选池，但失败样本仍在时间窗内，分数低，需要新的成功样本拉回
- 文件写入用锁文件 + 最新文件合并 + 临时文件 rename 原子替换；锁超时/写失败 fail-open（只更新本进程内存，不阻断请求）
- `/pi-chains reset` 清空共享状态（所有进程可见）；`PI_CHAINS_STATE` 可指定状态文件路径
- 物理模型直选完全不参与全局状态（pi 原生行为）

### 实验性：专用压缩模型（`compaction`）

> 默认关闭。官方 `route(request)` 的 `reason="direct"` 代表 agent loop 外请求（压缩摘要，也包含扩展直接调用 `streamSimple` 等）；因此这是**近似压缩识别**，开启后所有 `direct` 请求优先走 `compaction.models`。

- `compaction.enabled=true` 且 `models` 非空时：`reason="direct"` 优先从 `compaction.models` 按能力/健康/评分策略选模型
- 压缩候选失败/无可用/能力不符：`fallbackToChain=true` 回落普通虚拟链；`false` 直接报错
- 压缩候选涉及 provider/API 也会纳入懒挂钩（重试/看门狗/全局状态同样生效）
- 必须确认压缩候选 `contextWindow` 能容纳待压缩会话
- 物理模型直选不适用（route 只对虚拟模型调用）

## 失败分类（简化版）

优先级：**数字 HTTP 状态码 > 结构化 body `type` > 网络错误码 > 文本兜底**。

| 类别 | 例子 | 重试？ |
|---|---|---|
| `rate-limit` | 429 / `insufficient_quota` / `rate limit` | ✅ |
| `server` | ≥500 / `overloaded_error` / `api_error` | ✅ |
| `timeout` | 408 / `timed out` / `ETIMEDOUT` | ✅ |
| `network` | `ECONNREFUSED` / `socket hang up` / `fetch failed` | ✅ |
| `auth` | 401 / 403 / `invalid api key` | ❌ |
| `client` | 其他 4xx（400/404/413/451…） | ❌ |
| `abort` | AbortError / operation aborted | ❌ |
| `unknown` | 无法归类 | ❌ |

不可重试错误直接失败（不切下一个模型）；可重试错误在单模型内退避重试，耗尽后冷却并切链。

## 双运行时适配

- **懒挂钩**：`session_start` / `model_select` 时看 `ctx.model`；默认只选中虚拟模型（`pi-chains/<id>`）才安装请求钩子且只覆盖链候选用到的 API/provider；切回物理模型 / session 结束卸载钩子恢复原生流。
- **pi-rust（0.13.x）**：`getProvider` 只给 `id/name/auth`，用 `pi.registerProvider(apiProviderName, { api, streamSimple })` 覆盖 API 流，内部调用 `@earendil-works/pi-ai` 内置 `streamSimpleXxx` 直通防递归；卸载时 `unregisterProvider` 恢复原生 API。
- **JS 版 pi（1.10.x）**：保存原始 `stream/streamSimple` 后包装，卸载时恢复原函数。
- **虚拟链终局失败**返回通用不可重试错误（详情在 `/pi-chains`），避免 pi 内置 retry 再整轮重跑。

## 测试（全部假测，不调真实模型）

```bash
bun test test/
```

覆盖：配置默认值/深合并/非法值回落（config.test）、底部 UI 降级（showWidget 默认关）、交互命令 order/strategy 写回配置、实验性压缩模型（开/关 direct 选路、回落普通链）、策略预设（cache-first 粘 previous / balanced/fastest 不粘 / chain 严格顺序 / 预设权重与显式覆盖）、懒挂钩（虚拟模型包装链 provider、切物理卸载恢复、物理默认不挂、scope=all 显式全量）、分类器（含可配状态码/关键词规则）、冷却时间表、全局共享状态（文件持久化/跨实例/跨进程子进程/降级失败率与连续失败规则/成功清理/reset）、动态评分（ScoreBoard 公式/窗口/失败惩罚/预热/权重配置/10 个实践场景模拟）、虚拟链选路（最快候选/能力图片过滤/冷却跳过/retry 排除 failed）、独立重试核心（单模型重试/首字看门狗/首字停表回归/已产出不重放/abort/状态码逐次复位）、链组合（耗尽冷却切下一个/冷却跳过/成功失败记分）、物理模型直选（scope=virtual 时插件完全不拦截、由 pi 内置 retry 自己重试）、呈现层（物理选中清空 UI）、注册表面，以及 **真 pi 进程 + 本地假供应商（127.0.0.1 mock server）** 的 E2E（模型内重试成功、主模型失败切备用成功、物理直选走内置 retry、物理直选 scope=virtual 时插件不重试、虚拟链全失败不触发内置 retry 双重跑）。

> 设计文档：`docs/decoupling-retry-and-virtual-model.md`（重试与虚拟模型解耦最终方向）、`docs/global-shared-state-design.md`（跨进程全局模型健康状态设计）。
