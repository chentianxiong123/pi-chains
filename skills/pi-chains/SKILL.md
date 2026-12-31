---
name: pi-chains
description: 配置、运行和排查 pi-chains 插件（虚拟模型回退链、重试、首字看门狗、动态评分/策略预设、跨进程全局降级、图片能力过滤、实验性压缩模型、/pi-chains 命令）。当用户要配置虚拟模型链、选择策略/调优先级、排障重试或全局降级时使用本技能。
---

# pi-chains 配置与操作说明书

本文件是给 AI 助手的操作手册：教你怎么查看现状、修改 `~/.pi/pi-chains.json`、选择策略、验证配置并排查问题。

## 一、快速认知

pi-chains 是一个 pi 插件，做两件事：

1. **虚拟模型回退链**：配置里的每个 `chains.<id>` 注册成一个虚拟模型 `pi-chains/<id>`（出现在 `/model`）。候选链 = 用户手写的真实模型 ID 列表；模型的 contextWindow/input/reasoning/api 等元数据全部从 pi 的真实模型表（`ctx.modelRegistry` / `~/.pi/agent/models.json`）读取，**不要自己在 config 里复制模型元数据**。
2. **请求健壮性**：单模型内重试 + 首字看门狗 + 冷却/全局降级 + 动态评分；默认只对选中的虚拟模型生效（`retry.scope="virtual"`），物理模型直选交回 pi 原生 + pi 内置 retry。

配置路径：`~/.pi/pi-chains.json`（可用环境变量 `PI_CHAINS_CONFIG` 覆盖）。模型表路径：`~/.pi/agent/models.json`。全局健康/评分/降级状态文件：默认 `~/.pi/pi-chains-state.json`（可用 `PI_CHAINS_STATE` 覆盖）。

## 二、给 AI 的标准操作流程

### 1. 先查现状

```bash
cat ~/.pi/pi-chains.json
cat ~/.pi/agent/models.json        # 找 provider/model 的真实 ID
ls -la ~/.pi/agent/extensions/     # 应看到 pi-chains 软链
```

**不要凭记忆写模型 ID**：链候选必须能在 `~/.pi/agent/models.json` 的 `providers.<provider>.models[].id` 里找到；ID 可以含 `/`（例如 `cpa/agnes/agnes-3.0-flash` 的 provider 是 `cpa`，model id 是 `agnes/agnes-3.0-flash`）。

### 2. 配置虚拟模型链

```json
"chains": {
  "auto": [
    "provider/model-a",
    "provider/model-b"
  ],
  "coding": [
    "provider/model-c"
  ]
}
```

- 键名就是虚拟模型 ID（`pi-chains/auto`、`pi-chains/coding`）
- 数组顺序是链顺序（见策略预设对优先级的影响）
- 支持跨 provider 混排（写 `provider/model`）
- 候选缺失会在运行时跳过并 debug；整条链无可用候选时 `route()` 报错
- 改完 `/reload` 生效；也可以用 `/pi-chains order` 交互调整顺序（实时生效 + 写回配置）

### 3. 选择策略预设

`scoring.strategy` 有 5 套开箱即用预设：

| strategy | 行为 | 预设默认（weight/权重/样本） |
|---|---|---|
| `cache-first`（默认） | previous 上一成功模型健康就粘住保缓存；否则动态评分 | 成功率 100 / TTFT 10 / cap 50 / 失败惩罚 0；minSamples 3, window 20, warmup least-samples |
| `fastest` | 不粘缓存，重首字速度 | 30 / 30 / cap 100 / 失败惩罚 30；minSamples 2, window 15 |
| `balanced` | 不粘缓存，成功率+速度均衡 | 100 / 10 / 50 / 0；minSamples 3, window 20 |
| `reliable` | 不粘缓存，重成功率/失败惩罚 | 150 / 5 / cap 30 / 失败惩罚 100；minSamples 5, window 30 |
| `chain` | 严格按配置链顺序（仅跳过冷却/能力不符），不做动态评分 | 不评分 |

评分公式（系数全部可配）：

```
score = 成功率 × successRateWeight
      - min(平均首字秒 × ttftWeight, ttftPenaltyCap)
      - 失败率 × failurePenalty
```

注意：
- `loadConfig` 先按 `scoring.strategy` 应用预设作为基线，再把配置里显式写出的 `scoring.*` 字段覆盖上去；只改 `strategy` 不写权重就会用预设权重。
- 手动改文件换 strategy 时，如果原配置里已经显式写了旧权重，会覆盖新预设；要完全用新预设就把旧的显式权重删掉，或者用 `/pi-chains strategy`（它会写回新预设的全部权重）。
- `cache-first` / `fastest` 等动态策略会按结果评分；想“手动优先级永远第一”请用 `strategy: "chain"`。
- 样本不足 `minSamples` 时按 `warmup` 采样：`least-samples`（均匀、默认）或 `chain`（先补满第一个）或 `off`（不探索冷候选）。

### 4. 配置重试 / 看门狗 / 冷却

```json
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
"cooling": { "cooldownMs": 120000 }
```

- `retry.scope`：`virtual`（默认，只虚拟模型安装请求钩子；物理模型走 pi 内置 retry）或 `all`（物理模型也走插件重试，此时建议关 pi 内置 retry 避免双重）
- `maxAttempts`：每个模型内最大尝试次数（含首次）
- `ttft.firstTokenTimeoutMs`：首字超时毫秒，`0` 关闭；首字到达立即停表；空响应也重试
- `cooling.cooldownMs`：单模型重试耗尽后的冷却
- 分类规则可配：`retryStatus` 额外可重试状态码、`fatalStatus` 额外致命状态码（最高优先级）、`retryKeywords` 额外可重试文本词、`fatalKeywords` 额外致命文本词

### 5. 配置全局模型降级（跨进程/跨会话共享）

```json
"degrade": {
  "enabled": true,
  "persist": true,
  "statePath": "~/.pi/pi-chains-state.json",
  "windowMs": 600000,
  "minSamples": 3,
  "failureRate": 0.5,
  "consecutiveFailures": 3,
  "cooldownMs": 120000
}
```

- `provider/model` 的成功/失败/首字样本、连续失败、冷却到期时间存在 `statePath`（JSON，文件锁 + 原子 rename），多个 pi 进程/终端/pi-web/SDK 会话共享；`PI_CHAINS_STATE` 可覆盖路径；`persist:false` 仅进程内
- 时间窗 `windowMs` 内样本 ≥ `minSamples` 且（失败率 ≥ `failureRate` **或** 连续失败 ≥ `consecutiveFailures`）→ 全局冷却该模型 `cooldownMs`，所有虚拟链都跳过它
- 成功一次清冷却/连续失败；冷却到期回候选池，失败样本仍在窗口内压低评分
- `/pi-chains reset` 会先弹 confirm 确认，再清空全局状态

### 6. 实验性：专用压缩模型

```json
"compaction": {
  "enabled": false,
  "models": [],
  "fallbackToChain": true
}
```

- 默认关闭；开启且 `models` 非空时，`route(request)` 且 `reason === "direct"` 优先从 `compaction.models` 按能力/健康/评分选模型
- 官方 `direct` 是“agent loop 外请求”，包含压缩摘要也包含扩展直接调用 `streamSimple`，因此是近似识别
- 压缩候选失败/无可用：`fallbackToChain=true` 回落普通链；`false` 报错
- 压缩候选 `contextWindow` 必须足够装下待压缩会话，否则会失败/反复压缩；物理模型直选不适用

### 7. 底部 UI 与命令

`showStatus`（默认 true）控制底部一行状态；`showWidget`（默认 false）控制常驻链 widget。pi-web 常驻 widget 会占高度挤压布局，所以默认关闭。

| 命令 | 行为 |
|---|---|
| `/pi-chains` | notify 显示链/评分/冷却/降级/压缩模型/上次失败/会话统计 |
| `/pi-chains order`（`priority`） | `ctx.ui.select` 弹窗：选模型 → 置顶/上移/下移/取消 → 循环 → 完成；实时改顺序并写回配置 |
| `/pi-chains strategy` | `ctx.ui.select` 弹窗选 5 个预设之一；写回配置后需 `/reload` 生效 |
| `/pi-chains reset` | `ctx.ui.confirm` 确认后清空全局冷却/降级/评分样本 |

### 8. 生效与验证

1. 改配置：直接改 `~/.pi/pi-chains.json`（保持合法 JSON）或使用上述命令
2. `/reload` 重新加载插件（`order` 实时生效；`strategy` 必须 reload）
3. `/model` 选 `pi-chains/auto`
4. `/pi-chains` 查看状态；发消息后底部出现 `pi-chains/auto → 实际模型`
5. 不要用真实模型 API 做配置验证；开发/自测用 `bun test test/`（假流 + 本地 127.0.0.1 mock server E2E）

## 三、默认配置完整示例

```json
{
  "enabled": true,
  "showStatus": true,
  "showWidget": false,
  "chains": { "auto": ["provider/model-a", "provider/model-b"] },
  "retry": {
    "scope": "virtual",
    "maxAttempts": 3,
    "backoff": { "baseDelayMs": 3000, "maxDelayMs": 60000, "multiplier": 2, "jitter": 0.1 },
    "retryStatus": [], "fatalStatus": [], "retryKeywords": [], "fatalKeywords": []
  },
  "ttft": { "firstTokenTimeoutMs": 20000 },
  "cooling": { "cooldownMs": 120000 },
  "compaction": { "enabled": false, "models": [], "fallbackToChain": true },
  "degrade": {
    "enabled": true, "persist": true, "statePath": "~/.pi/pi-chains-state.json",
    "windowMs": 600000, "minSamples": 3, "failureRate": 0.5,
    "consecutiveFailures": 3, "cooldownMs": 120000
  },
  "scoring": {
    "strategy": "cache-first", "enabled": true, "minSamples": 3, "window": 20,
    "warmup": "least-samples", "successRateWeight": 100, "ttftWeight": 10,
    "ttftPenaltyCap": 50, "failurePenalty": 0
  }
}
```

## 四、安装 / 加载

```bash
# 本地仓库软链加载
ln -sfn /mnt/shared/pi-chains ~/.pi/agent/extensions/pi-chains
# 或 GitHub 安装
pi install git:github.com/chentianxiong123/pi-chains
# 改完配置/文件后
/reload
```

- 插件包：`extensions/pi-chains.ts`（接入层），`lib/*`（retry/state/score/chains/executor/present/classify/config/core/health），`skills/pi-chains/SKILL.md`（本说明书），`docs/`（两份设计文档）
- 环境变量：`PI_CHAINS_CONFIG`、`PI_CHAINS_STATE`、`PI_CHAINS_DEBUG`

## 五、排障清单

| 现象 | 检查/处理 |
|---|---|
| `/model` 没有 `pi-chains/auto` | `enabled` 是否为 true；`chains.auto` 是否非空；配置 JSON 是否合法；是否 `/reload`；extensions 软链是否存在 |
| 选虚拟模型后没走链/报“链上没有可用模型” | `chains.auto` 里每个 `provider/model` 是否在 `~/.pi/agent/models.json` 存在；provider 拼写/cpa 是否存在 |
| 物理模型没有插件重试 | 默认 `retry.scope="virtual"` 是故意的：物理模型走 pi 内置 retry；要用插件重试设 `scope:"all"` 并关 pi 内置 retry |
| 虚拟链失败后又被内置 retry 跑很多次 | 插件已把虚拟链终局失败设为不可重试通用消息；检查是否加载了旧版插件（`/reload` / git pull） |
| 底部仍显示常驻链面板 | 旧版本或 `showWidget` 为 true；设 `"showWidget": false` 后 `/reload` |
| 模型冷却了 | `/pi-chains` 看冷却列表；`/pi-chains reset`（需 confirm）清空；检查 `degrade` 阈值和 `cooling.cooldownMs` |
| 动态评分不换模型 | 当前 strategy 是 `cache-first`（previous 健康会粘住）或 `chain`（严格顺序）；要速度优先换 `fastest`/`balanced` 并 reload |
| 压缩模型没生效 | `compaction.enabled=true` 且 `models` 非空；只影响 `reason="direct"`；检查候选存在且上下文窗口够大 |
| 状态文件写不进去/多进程不同步 | 检查 `statePath` 权限/目录；`persist:false` 可退回进程内；`PI_CHAINS_DEBUG=1` 看 debug 日志 |

## 六、不要做

- 不要修改 `~/.pi/agent/models.json` 来创建虚拟模型（虚拟模型由插件 `registerVirtualModel` 注册）
- 不要把虚拟模型 provider `pi-chains` 当成真实 provider 写进 models.json
- 不要在 `chains` 放不存在的 provider/model（运行时会被跳过，整链空会报错）
- 不要给压缩模型选上下文窗口小于会话的模型；不要把 `compaction` 当成只对压缩摘要生效（direct 也含其他直接调用）
- 不要在 `retry.scope="virtual"` 默认下期待物理模型被插件重试；也不要同时开 `scope="all"` 和 pi 内置 retry 导致双重整轮重跑
- 不要用真实 API 做红队/配置测试；跑 `bun test test/` 即可（全假测）
