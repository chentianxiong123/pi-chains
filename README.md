# pi-chains

> 单插件 **pi-chains**：独立的重试层 + 用户自愿配置的虚拟模型回退链（动态评分选最快候选 + 失败冷却/回退）。两者解耦：
> **重试**只对同一个模型重试（物理模型直选也能用，不切模型、不冷却）；**虚拟模型**才带链、动态评分、冷却和耗尽切下一个。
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
  "chains": {
    "auto": ["cpa/sensenova-6.9-flash", "cpa/glm-5.3-flash"]
  },
  "retry": {
    "maxAttempts": 3,
    "backoff": { "baseDelayMs": 3000, "maxDelayMs": 60000, "multiplier": 2, "jitter": 0.1 },
    "retryStatus": [],
    "fatalStatus": [],
    "retryKeywords": [],
    "fatalKeywords": []
  },
  "ttft": { "firstTokenTimeoutMs": 20000 },
  "cooling": { "cooldownMs": 120000 },
  "scoring": {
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
| `showStatus` | `true` | 是否显示底部状态行/链 widget/非 UI stderr 提示 |
| `chains` | `{}` | 虚拟模型 id → 候选链 `["provider/model", ...]`；每条注册成虚拟模型 `pi-chains/<id>`。留空则不注册虚拟模型；重试仍对所有模型生效 |
| `retry.maxAttempts` | `3` | **每个模型内**最大尝试次数（含首次） |
| `retry.backoff` | 3000/60000/2/0.1 | 基础延迟 / 上限 / 指数倍数 / 抖动 |
| `ttft.firstTokenTimeoutMs` | `20000` | 首字看门狗毫秒；`0` 关闭。首字到达即停表 |
| `cooling.cooldownMs` | `120000` | 模型失败后冷却毫秒；`0` 不冷却 |
| `retry.retryStatus` | `[]` | 额外可重试 HTTP 状态码（并集到内置 408/429/5xx） |
| `retry.fatalStatus` | `[]` | 额外致命 HTTP 状态码（最高优先级，覆盖可重试判断） |
| `retry.retryKeywords` | `[]` | 额外可重试文本关键词 |
| `retry.fatalKeywords` | `[]` | 额外致命文本关键词（优先级最高） |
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

环境变量：`PI_CHAINS_CONFIG`（覆盖配置文件路径）、`PI_CHAINS_DEBUG`（stderr 调试日志）。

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

- **pi-rust（0.13.x）**：`getProvider` 只给 `id/name/auth`，用 `pi.registerProvider(apiProviderName, { api, streamSimple })` 覆盖 catalog 中各模型 API 的流实现（重试对所有模型生效），内部调用 `@earendil-works/pi-ai` 的内置 `streamSimpleXxx` 直通防递归。选中虚拟模型（`ctx.model` 是 `pi-chains/<id>`）时走链组合；物理模型直选只做单模型重试。
- **JS 版 pi（1.10.x）**：provider 对象带 `stream/streamSimple`，直接包装并 `registerProvider(base)`。

## 测试（全部假测，不调真实模型）

```bash
bun test test/
```

覆盖：分类器（含可配状态码/关键词规则）、冷却时间表、动态评分（ScoreBoard 公式/窗口/失败惩罚/预热/权重配置/10 个实践场景模拟）、虚拟链选路（最快候选/能力图片过滤/冷却跳过/retry 排除 failed）、独立重试核心（单模型重试/首字看门狗/首字停表回归/已产出不重放/abort/状态码逐次复位）、链组合（耗尽冷却切下一个/冷却跳过/成功失败记分）、物理模型直选（只重试不切模型不冷却）、呈现层、注册表面，以及 **真 pi 进程 + 本地假供应商（127.0.0.1 mock server）** 的 E2E（模型内重试成功、主模型失败切备用成功、物理模型直选只重试不切备用）。

> 设计文档：`docs/decoupling-retry-and-virtual-model.md`（重试与虚拟模型解耦最终方向）。
