# pi-chains 全局模型健康状态设计（跨进程共享文件）

> 2026-12-29 · 对应提交 `575935d`
> 桌面副本：`/home/a1/桌面/pi-chains全局模型健康状态设计_2026-12-29.md`

## 1. 背景：为什么必须是跨进程共享

目标是“类似网关的全局降级”：某模型在这段时间失败多/慢，就全局降级，所有虚拟链、所有 pi 会话都避开它，直到时间窗过去或恢复。

但 pi 的会话/进程模型不是统一内存：

| 运行方式 | 进程/扩展状态 |
|---|---|
| 终端 `pi`（TUI）/ `pi --print` / `pi --mode rpc` | 每次启动独立 OS 进程 |
| pi-web（源码 v0.24.1） | 多个会话在同一个 Node 进程内，`createAgentSessionFromServices` 注册在 `globalThis.__piSessions`；但每个会话各自 `createAgentSessionServices` 新建 `EventBus`/`ResourceLoader`/`ExtensionRunner`，扩展 factory 每会话重新调用 |
| pi 核心扩展加载（v1.11.0） | `packages/coding-agent/src/core/extensions/loader.ts` 缓存的是 `ExtensionFactory` 函数，`initializeExtension` 对每个 session 重新执行 factory；模块级单例不可靠 |
| pi-cpui 桌面 UI | 主 agent / 每个 agent tab / side chat 通过 `PiRpcClient::spawn` 各自起 `pi --mode rpc` 子进程 |
| SDK（`createAgentSession`） | 可能同进程多 session，也可能子进程；每 session 独立 ExtensionRunner，factory 状态不共享 |

结论：**插件闭包内的 `health`/`scoring` 只在单个扩展实例内有效，无法做跨会话/跨进程全局降级**。必须有一份所有进程都能读写的共享状态文件，再加进程内内存缓存减少 IO。

## 2. 状态文件

- 默认路径：`~/.pi/pi-chains-state.json`
- 覆盖方式：
  - 环境变量 `PI_CHAINS_STATE`
  - 配置 `degrade.statePath`（支持 `~/` 展开；相对路径按 cwd 解析）
  - `degrade.persist: false` → 不写文件，只用当前进程内存
- 格式（version 1）：

```json
{
  "version": 1,
  "models": {
    "cpa/sensenova-6.9-flash": {
      "samples": [
        { "at": 1767000000000, "ok": true, "ttftMs": 420 },
        { "at": 1767000001000, "ok": false }
      ],
      "consecutiveFailures": 1,
      "coolingUntil": 0,
      "lastError": "HTTP 500",
      "updatedAt": 1767000001000
    }
  }
}
```

- 样本上限：至少保留 `max(scoring.window, 100)` 条，且（当 `degrade.enabled`）只保留 `degrade.windowMs` 时间窗内的样本
- 冷却到期时间过期后读/写时自动清零；空记录自动清理，文件大小有界
- 注意：这是“模型健康账本”，不是完整请求日志；每模型最多保存有界样本

## 3. 状态读写与并发

实现：`lib/state.ts` → `createGlobalState(config)`，同时暴露 `health: Health` 与 `scoring: ScoreBoard`，供路由/执行/呈现共用同一份状态。

### 读（内存缓存 + 文件变化刷新）
- 进程内维护 `Map<key, ModelRecord>` 缓存
- 每次读状态前 `statSync(statePath)` 比较 `mtimeMs:size`：
  - 未变化 → 直接用内存缓存（零解析）
  - 变化 → 读文件、按当前时间窗/容量裁剪、替换内存缓存
- 不做后台轮询；读发生在路由判断/状态命令时
- 见 `lib/state.ts:refresh()`

### 写（锁 + 合并 + 原子替换）
- 锁文件：`${statePath}.lock`，用 `openSync(path, "wx")` 原子创建；内容记录 pid + 时间
- 锁等待最长约 800ms（`Atomics.wait` 短暂休眠重试）
- 过期锁：mtime 超过 5s 视为 stale 并清理（防进程崩溃留锁）
- 持锁后：
  1. 重新读最新状态文件（合并其他进程的更新）
  2. 修改目标 `provider/model` 记录
  3. 裁剪过期/超量样本
  4. 写临时文件 `${statePath}.${pid}.${rand}.tmp` → `renameSync` 原子替换
  5. 更新本进程内存缓存与文件 stamp
- 锁超时/写失败：**fail-open** — 只更新本进程内存并 `PI_CHAINS_DEBUG` 打日志，不阻断请求；不会覆盖损坏文件

### 已知限制
- fail-open 时该次更新不落盘，其他进程暂时看不到；下次成功写入后恢复
- 多进程高频同时写会串行化（个人使用场景冲突很少）
- 没有跨进程通知/推送，其他进程靠读时 stat 变化发现更新（即时到毫秒级）

## 4. 降级算法（全局，可配）

配置节 `degrade`：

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

规则（在 `scoring.recordFailure` 写入失败样本时判断）：
1. 取时间窗 `[now - windowMs, now]` 内样本
2. 若样本数 ≥ `minSamples`：
   - 失败率 = 窗口内失败数 / 窗口内总数
   - 若 `失败率 ≥ failureRate` **或** `consecutiveFailures ≥ consecutiveFailures`（记录里的连续失败计数，跨请求累计）
   - → 设置 `coolingUntil = max(coolingUntil, now + cooldownMs)`
3. 阈值判断独立：`degrade.enabled=false` 时只记样本，不触发降级

写入结果时机（仅虚拟模型链请求）：
- 候选成功 → `scoring.recordSuccess(key, ttftMs)`：追加成功样本、`consecutiveFailures=0`、清 `coolingUntil`、清 `lastError`
- 候选重试耗尽 → `health.markCooling(model, error)`（旧 `cooling.cooldownMs` 冷却 + lastError），随后 `scoring.recordFailure(key)`（追加失败样本、连续失败+1、评估降级）
- 物理模型直选请求（默认 `retry.scope="virtual"`）完全不被插件拦截：不写/不读全局账本，走 pi 原生流 + pi 内置 retry

路由时全局状态如何生效（`lib/chains.ts`）：
- 能力硬过滤后，用 `health.isHealthy(key)` 过滤冷却/降级候选
- 全部候选都处于冷却时仍从可用池选第一个（避免死锁）
- 之后按动态评分选择（见《重试与虚拟模型解耦》）

`/pi-chains reset` → `state.resetAll()`：持锁写空状态文件，所有进程读时看到清空。

## 5. 与动态评分/重试层的协作

- `lib/retry.ts`：纯单模型重试核心，不知道全局状态；成功返回 `ttftMs`
- `lib/executor.ts`：
  - 虚拟模型链（`chainId` 存在）成功 → 记全局成功样本；耗尽 → root health 冷却 + 记失败样本
  - 物理模型直选（`chainId` 不存在）→ 只跑重试核心，不写全局状态
- `lib/chains.ts`：读全局 health（冷却）+ 全局 scoring（评分/预热）选候选取舍
- `lib/present.ts`：读全局 health 显示冷却剩余；`/pi-chains` 显示冷却列表 + 每候选样本/均首字/分数 + 全局降级参数与状态文件路径

## 6. 性能与代价

- 插件常驻/加载：与之前相同，factory 只注册虚拟模型/命令/事件，无定时器、无后台线程、无主动网络
- 物理模型直选：懒挂钩不安装（切回物理时卸载并恢复原生流/API），无 JS 桥接、不进行全局状态写入/评分记录；仅扩展加载与 model_select 判断的微秒级成本
- 虚拟模型请求：每个成功结果写一次状态文件（锁+JSON+rename），每个耗尽失败写两次（markCooling + recordFailure）；读状态每次 `statSync`（微秒级）
- 状态文件有界：每模型最多约 100 条样本（或 `scoring.window` 更大时取窗口值），不会无限增长
- 相比模型延迟（百毫秒～秒级），状态文件 IO 开销可忽略；多进程锁竞争在个人使用下极少

## 7. 测试覆盖（全部假测）

`bun test test/`：**104 pass / 0 fail**。全局状态相关（`test/state.test.ts`）：
- 同进程两个 `state` 实例共享同一文件：一边降级另一边立即看到
- 失败率规则：1/3 失败不降级、2/4（0.5）降级
- 连续失败规则：失败率低但连续失败达阈值也降级
- 成功清冷却/连续失败
- 重启/新实例继承持久化样本与冷却
- `resetAll` 跨实例清空
- `degrade.enabled=false` 只记不降
- `persist=false` 不创建文件
- **跨进程子进程测试**：`spawnSync("bun", ...)` 子进程写入 3 次失败 → 父进程新实例读到降级与样本

## 8. 当前未完成 / 明确边界

- 插件尚未加载到用户环境、未做真实模型验证（`~/.pi/agent/extensions/` 无 `pi-chains` 软链）
- 已实现懒挂钩：默认只虚拟模型走插件重试，物理模型交回 pi 内置 retry；`retry.scope="all"` 可改回全量
- 未实现：三态熔断/半开探测、配额跨进程 store、主动探测、协议/参数整流、Web 面板、评分持久化外的决策日志
- 公式结构固定为“成功率 − 首字延迟 − 失败惩罚”三项（系数/窗口/预热/分类规则/降级参数均可配）
