# 实用性方向重构计划（baseline-20261228 之后）

> 背景：pi-retry-kit v0.7.x 功能全，但执行层与 pi-ai 接口没真正接通
> （`produce()` 不透传 options → TTFT abort 和 onResponse 都是摆设），
> 且配置面偏大（虚拟模型、allowlist/denylist、按模型 glob 覆盖）。
> 用户实际场景：**固定一个主模型 + 一个备用模型兜底**。

## 原则

- **两个模型之间的降级兜底**，不引入虚拟模型舰队
- 配置越少越好，默认值即生产值
- 先修正确性 bug，再谈新功能

## 保留（真实价值）

1. **请求层静默重试** —— 429/5xx/网络/超时，指数退避，尊重 retry-after
2. **TTFT 首字看门狗** —— N 秒无首字 → abort 并重试（**必须先修 signal 透传**）
3. **熔断** —— 主模型连续失败 → 熔断，切备用
4. **单备用模型兜底** —— `primary` → `fallback`（一个），透传完整对话上下文
5. **precondition 限量 3 次** —— 400/409/422 不傻重
6. **已产出内容不可重放**（committed）—— 设计正确，保留
7. **尊重用户 abort** —— 永不重试、不计熔断

## 砍掉 / 简化（花哨）

| 原功能 | 处理 |
|---|---|
| 虚拟模型 `pi-resilience/auto` + `route()` | **砍**。固定主模型，直接包装当前 provider；备用只在熔断时切 |
| `retry.mode: allowlist/denylist` + `matchStatus`/`matchText` | **砍**。保留 `all` + 分类器 |
| `ttft.models` / `breaker.models` 按模型 glob 覆盖 | **砍**。模型少，用不上 |
| `maxTotalWaitMs` | 砍（默认 0 不限） |
| `retry.maxAttempts: 40` | 降为 **10** |
| `breaker.failureThreshold: 1` | 升为 **3**（一次抖动就熔断主模型太激进） |
| pi-notify | **独立插件，不打包进本重构**；若保留需修 stdout 污染（改 stderr） |
| 统计计数 | 保留最小集（attempts/recovered/failedOver），够调试即可 |

## 先修的正确性 bug

1. **`executor.ts`：`attemptOptions` / `wrappedOptions` 死代码** —— `produce()` 不接收
   options，`attemptController.signal` 和注入的 `onResponse` 从未传给 provider。
   后果：TTFT 看门狗 abort 不了实际请求；`lastStatus` 永远 undefined →
   分类器拿不到权威状态码、`matchStatus`/`respectRetryAfter` 失效。
   修法：`produce: (opts) => origStream.call(base, model, context, opts)`，
   `tryCandidate` 调 `produce(attemptOptions)`。
2. **pi-notify 写 stdout** → `--mode json` 污染（若保留则改 stderr）。
3. `effectiveMax` 在分类器收紧 `attemptMax` 之前捕获（off-by-one，低危）。

## 配置目标形态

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
  "ttft": { "enabled": true, "firstTokenTimeoutMs": 20000, "retryOnEmpty": true },
  "breaker": { "enabled": true, "failureThreshold": 3, "resetTimeoutMs": 120000, "cooldownMs": 60000 },
  "primary":   { "provider": "cpa", "model": "sensenova-6.8-flash-lite" },
  "fallback":  { "provider": "cpa", "model": "glm-5.3-flash" }
}
```

## 验收

- `bun test test/` 全绿（同步更新测试）
- 真实 pi 会话中模拟主模型 500 → 静默重试 → 成功
- 模拟主模型持续失败 → 熔断 → 切备用模型，对话上下文完整
- TTFT 卡死 → 看门狗 abort → 重试（**修完 signal 后必须验证**）
