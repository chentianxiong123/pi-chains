# pi-retry-kit

> 单插件 **pi-try**：虚拟模型回退链 + 请求层自管重试（单模型内重试 → 耗尽冷却 → 切链上下一个）。
> 不注入消息、不依赖 pi 内置 retry、不透传失败候选的输出；内容一旦产出绝不重放。

## 它做什么

在 `~/.pi/pi-try.json` 里配若干条回退链，每条链注册成一个虚拟模型 `pi-try/<chain>`：

- **虚拟模型**：`/model` 里可选 `pi-try/auto`，pi 每次请求前调 `route()` 选一个真实物理模型；内置 footer 会显示 `auto → 实际物理模型`。
- **单模型内重试**：自己跑 attempt 循环，指数退避；默认最多 3 次。**首字看门狗**（默认 20s）在首个 token 到达时立即停表；空响应也重试。
- **冷却**：该模型重试耗尽 → 进入 cooling（默认 120s），切到链上下一个模型，从第 1 次重新试。冷却到期自动恢复，成功一次提前清除。
- **粘性**：上一成功模型健康时后续请求继续用它（保 prompt cache）；失败/冷却后才沿链往下走。
- **不重放**：已产出内容后出错直接上交错误；用户 abort 立刻停，不冷却、不切模型。
- **呈现**：底部一行 `setStatus`（虚拟链 → 当前物理模型 + 重试/冷却）；
  可展开 `setWidget` 明细（pi-web 在底部状态区，官方 TUI 在编辑器上方）。
- **`/pi-try`**：查看链/冷却/会话统计；`/pi-try reset` 清除冷却。

> 和 pi 内置 retry 的关系：插件在请求层自管重试；**建议在 `~/.pi/agent/settings.json` 把 `retry.enabled` 设为 `false`**，避免插件终局失败后内置 retry 再整轮重跑一遍。

## 安装

```bash
pi install git:github.com/chentianxiong123/pi-retry-kit
```

本地调试：symlink 到 `~/.pi/agent/extensions/`，或 `pi -e ./pi-retry-kit`。

## 配置 `~/.pi/pi-try.json`

```json
{
  "enabled": true,
  "showStatus": true,
  "chains": {
    "auto": ["cpa/sensenova-6.9-flash", "cpa/glm-5.3-flash"]
  },
  "retry": {
    "maxAttempts": 3,
    "backoff": { "baseDelayMs": 3000, "maxDelayMs": 60000, "multiplier": 2, "jitter": 0.1 }
  },
  "ttft": { "firstTokenTimeoutMs": 20000 },
  "cooling": { "cooldownMs": 120000 }
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件总开关 |
| `showStatus` | `true` | 是否显示底部状态行/链 widget/非 UI stderr 提示 |
| `chains` | `{}` | 链 id → `["provider/model", ...]`；每条注册成虚拟模型 `pi-try/<id>`。留空则不注册虚拟模型，只对当前物理模型做单模型重试 |
| `retry.maxAttempts` | `3` | **每个模型内**最大尝试次数（含首次） |
| `retry.backoff` | 3000/60000/2/0.1 | 基础延迟 / 上限 / 指数倍数 / 抖动 |
| `ttft.firstTokenTimeoutMs` | `20000` | 首字看门狗毫秒；`0` 关闭。首字到达即停表 |
| `cooling.cooldownMs` | `120000` | 模型失败后冷却毫秒；`0` 不冷却 |

环境变量：`PI_TRY_CONFIG`（覆盖配置文件路径）、`PI_TRY_DEBUG`（stderr 调试日志）。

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

- **pi-rust（0.13.x）**：`getProvider` 只给 `id/name/auth`，用 `pi.registerProvider(apiProviderName, { api, streamSimple })` 覆盖对应 API 的流实现，内部调用 `@earendil-works/pi-ai` 的内置 `streamSimpleXxx`，只拦截配置链涉及的 provider，其余直通。
- **JS 版 pi（1.10.x）**：provider 对象带 `stream/streamSimple`，直接包装并 `registerProvider(base)`。

## 测试（全部假测，不调真实模型）

```bash
bun test test/
```

覆盖：分类器、冷却时间表、虚拟链选路（粘性/冷却跳过/retry 起点）、执行器（单模型重试/首字看门狗/首字停表回归/耗尽切链/已产出不重放/abort/状态码逐次复位）、呈现层、注册表面，以及 **真 pi 进程 + 本地假供应商（127.0.0.1 mock server）** 的 E2E（模型内重试成功、主模型失败切备用成功）。
