# pi-retry-kit

> **pi 工具包**，当前含两个扩展：
>
> - **pi-resilience** —— 一个插件，三重静默防护：**静默重试 + 首字看门狗 + 熔断/两模型降级兜底**。包装 provider 的 `stream`/`streamSimple`，在**请求层**内部重试/切换。全程**无感**（不发消息、不注入、不依赖 pi 内置 retry）、**无缝**（切备用模型时透传同一个对话上下文）。pi 和模型全程无感知。
> - **pi-notify** —— 回合结束后**桌面通知**（OSC 777 / Kitty OSC 99 / Windows toast），零依赖，只写 stdout escape 序列。

## 为什么需要它

pi 内置 retry 只按「错误」分类重试，且把 `insufficient_quota` / `quota exceeded` / `billing` 等判为**不可重试**直接快速失败；也处理不了「没报错但半天不吐第一个字」的排队/冷启动问题。本插件把整个重试/切换搬到 provider 请求层，**静默**地：

- **重试**：一切报错（配额/429/5xx/网络/超时/overflow）都重试；
- **首字看门狗**：`firstTokenTimeoutMs` 内无首个真实 token → abort 并重试；空响应也重试；
- **熔断 + 两模型降级兜底**：主模型连续失败（重试耗尽仍失败 = 判死刑）→ **熔断**该模型 `resetTimeoutMs`，并**自动切到唯一备用模型**（备用同样走完整重试 + 透传上下文）。

> 设计取舍：**只有两个模型**（`primary` → `fallback`），不引入虚拟模型舰队。固定主模型、备用兜底，是最常用也最不易出错的形态。

## 安装

```bash
pi install git:github.com/chentianxiong123/pi-retry-kit
```

> 或本地：`pi -e ./pi-retry-kit`。

## pi-notify（回合后自动通知）

监听 **`agent_settled`**（整轮完整跑完、等待输入时）→ 发终端桌面通知「Pi: Ready for input」。支持：

- **OSC 777**：Ghostty / iTerm2 / WezTerm / rxvt-unicode；
- **OSC 99**：Kitty；
- **Windows toast**：Windows Terminal (WSL)。

零依赖，只写 stdout escape 序列，不注入消息、不改变任何请求行为。与 pi-resilience 无关（这是「执行完提醒我」，不是容错）。

## 配置 `~/.pi/pi-resilience.json`

一个扁平 JSON，分节 `retry` / `ttft` / `breaker`，**每节可独立开关**（`enabled: false`），外加 `primary` / `fallback` 两个模型。

```json
{
  "enabled": true,
  "showStatus": true,
  "retry": {
    "enabled": true,
    "maxAttempts": 10,
    "backoff": { "baseDelayMs": 3000, "maxDelayMs": 60000, "multiplier": 2, "jitter": 0.1 },
    "respectRetryAfter": true,
    "retryOnOverflow": true
  },
  "ttft": {
    "enabled": true,
    "firstTokenTimeoutMs": 20000,
    "retryOnEmpty": true
  },
  "breaker": {
    "enabled": true,
    "failureThreshold": 3,
    "resetTimeoutMs": 120000,
    "cooldownMs": 60000
  },
  "primary":  { "provider": "cpa", "model": "sensenova-6.8-flash-lite" },
  "fallback": { "provider": "cpa", "model": "glm-5.3-flash", "maxAttempts": 8 }
}
```

### retry（错误静默重试）

| 字段 | 默认 | 说明 |
|---|---|---|
| `maxAttempts` | `10` | 主模型单请求最大尝试次数（含首次） |
| `backoff` | 3000/60000/2/0.1 | 基础延迟 / 单次上限 / 指数倍数 / 抖动 |
| `respectRetryAfter` | `true` | 尊重服务端 `retry-after` 头 |
| `retryOnOverflow` | `true` | 上下文溢出也重试（`false` = 快速失败给 compaction） |

### 失败分类（错误码优先，限量重试）

> **分类器只信数字 HTTP 状态码，不信错误文本**。判定优先级：
>
> 1. **数字 HTTP 状态码**（executor 从 `onResponse` 拿 `resp.status`）——权威；
> 2. **结构化 body 字段**（`{"type":"failed_precondition_error","code":"9"}`）；
> 3. **Node 网络码**（`ECONNREFUSED`/`ETIMEDOUT`/`socket hang up`）；
> 4. **文本关键词**——仅兜底。

| 类别 | 状态码 | 重试 | 上限 | 说明 |
|---|---|---|---|---|
| `auth` | 401 / 403 | ❌ | — | 坏凭证，重试无意义 |
| `rate-limit` | 429 | ✅ | 配置 | 配额/限流，等退避可能自愈 |
| `timeout` | 408 | ✅ | 配置 | 超时 |
| `network` | —（连接错误） | ✅ | 配置 | `ECONNREFUSED`/`ECONNRESET` 等 |
| `provider` | ≥500 | ✅ | 配置 | 服务端过载/内部错 |
| **`precondition`** | **400 / 409 / 422** | ✅ | **3** | 内容/前置条件/安全校验类，限量 3 次 |
| `abort` | — | ❌ | — | 用户取消，永不重试、不计熔断 |
| `unknown` | 其余 4xx | ❌ | — | 请求本身有问题 |

> **限量不放大**：分类器声明的 `maxAttempts`（如 precondition=3）executor 只收紧，绝不放大超配置预算。
> **分类器一票否决**：`auth`(401/403) 和 `unknown` 永不重试，设计如此。

### ttft（首字看门狗）

| 字段 | 默认 | 说明 |
|---|---|---|
| `firstTokenTimeoutMs` | `20000` | 首字阈值（ms）：超过仍无首个真实 token → abort 并重试 |
| `retryOnEmpty` | `true` | 流正常结束但零内容（空响应）也重试 |

### breaker（熔断 + 自动切模型）

| 字段 | 默认 | 说明 |
|---|---|---|
| `failureThreshold` | `3` | 连续失败多少次后熔断（`open`） |
| `resetTimeoutMs` | `120000` | 熔断多少秒恢复：`open` 后等这么久才进 `half-open` 放一个探测请求 |
| `cooldownMs` | `60000` | 单次失败后的冷却（ms）；临时错(network/timeout/鉴权)自动用 **5s** |

> **熔断状态机**：`closed` →(连续失败≥阈值)→ `open`(拒绝) →(`resetTimeoutMs` 后)→ `half-open`(放 1 个探测) →(成功)→ `closed`，→(失败)→ 再 `open`。
> **哪些失败计入熔断**：只有可重试类失败（429/5xx/网络/超时/precondition）在重试耗尽后计入；`auth`、`unknown`、用户 `abort` 不计入。

### primary / fallback（两模型降级兜底）

| 字段 | 说明 |
|---|---|
| `primary` | 主模型 `{ provider, model }` |
| `fallback` | 唯一备用模型 `{ provider, model, maxAttempts }` |

主模型熔断/耗尽 → 切备用，透传完整对话上下文，用户无感。

## 工作原理（无感 + 无缝）

```
pi dispatch 到主模型（固定）
  ↓ provider.stream（被包装）
  静默重试 + 首字看门狗（自管）
  ↓ 重试耗尽 → 熔断主模型
  切唯一备用模型（透传同一对话上下文 + 内容前事件缓冲）
```

1. 包装当前 provider 的 `stream`/`streamSimple`（主模型和备用模型的 provider 都会包）；
2. 只重试/切换「**尚未产出任何内容**」的失败（内容无法安全重放）；`committed`（已产出）直接上交；
3. **唯一硬例外**：用户 `abort` —— 尊重意志，永不重试、不计熔断失败。

### 无感
包装在请求层，内部重试，从不 `pi.sendMessage`、不注入消息、不依赖 pi 内置 retry。pi 看到的是**一条正常流**。

### 无缝（切模型）
切到备用时透传同一个 `TranscriptContext`（完整对话）＋「内容前」事件缓冲（失败候选丢弃），无重复 `start`、无污染。

## 可见性（什么时候有字）

| 场景 | TUI（footer 常驻状态条） | print / `--mode json`（无 footer） |
|---|---|---|
| 重试中 | ✅ footer「重试 #2/10（错误HTTP 503，等3s）」 | ❌ 静默 |
| 熔断/冷却 | ✅ footer「熔断开(还58s)」 | ❌ 静默 |
| **救回成功** | ✅ footer「(重试1)」 | ✅ **stderr** `[pi-resilience] fake/m 重试 2 次后恢复` |
| **切模型** | ✅ footer | ✅ **stderr** `[pi-resilience] 主模型 a 不可用，切到 b` |
| **最终失败** | ✅ footer | ✅ **stderr** `fake/m: 503（试 10 次 [provider]）` |
| 用户取消 | ✅ `已由用户取消` | ✅ 同 |

> **stderr 不写 stdout**：`--mode json` 下 stdout 被逐行解析，塞一行会破坏 JSON。
> **TUI 判据是 `ctx.hasUI`**：print/rpc 下 `ctx.ui` 是 no-op，靠「setStatus 在不在」分不清 TUI 和非交互。
> **`showStatus:false`**：footer 和 stderr 播报都闭嘴。

## 命令

- `/pi-resilience` —— 显示配置、主/备用电路状态（closed/open/half-open + 恢复时间）、本会话统计。

## 开发（本仓库）

```bash
bun install
bun test test/          # 一键回归
```

## 测试（`bun test test/`）

| 文件 | 测什么 |
|---|---|
| `test/core.test.ts` | 纯函数（退避/首字阈值/keyOf） |
| `test/reliability.test.ts` | 熔断决策（closed/open/half-open，阈值/恢复） |
| `test/executor.test.ts` | 执行层（fake-stream 可控事件流：重试/看门狗/熔断/切模型） |
| `test/classify.test.ts` | 分类器码优先（status 覆盖误导文本 / IP 不误判 / body type 映射） |
| `test/strict.test.ts` | 严格/边界（极端退避/abort/并发/熔断临界/失败可见性/announce） |
| `test/smoke.test.ts` | 注册表面（API stub：命令/事件注册，无虚拟模型） |
| `test/e2e.test.ts` | 端到端（真 pi + mock-server 假供应商） |

## 发布（Release）

打 tag 即发布：`git tag v0.8.0 && git push origin v0.8.0`。

## 已修复的真实 bug（回归测试钉住的）

- **`produce()` 不透传 options** → TTFT 看门狗的 abort signal 和注入的 `onResponse` 从未到达 provider 请求，看门狗 abort 不了卡死的 HTTP 请求、`lastStatus` 永远 undefined。已修：`produce(opts)` → `produce(attemptOptions)`。
- stale ctx 崩溃（`Cannot read properties of undefined (reading 'input')`）：秒表定时器闭包捕获旧 ctx → 改用模块级 `liveCtx` + 生命周期 dispose。
- 全失败时只说「所有模型均不可用」丢原因 → 候选被熔断/冷却 skip 也留字。

## 参见

- [docs/pragmatic-plan.md](docs/pragmatic-plan.md) —— 实用性方向重构计划（两模型降级兜底，砍虚拟模型舰队）
- [docs/pi-extension-guide.md](docs/pi-extension-guide.md) —— pi 扩展开发笔记
