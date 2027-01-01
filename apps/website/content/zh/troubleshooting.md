# 任务排障指南

先找到 `runId`，用运行详情判断问题发生在版本选择、排队、执行还是结果上报阶段。只有确认任务没有造成重复副作用的风险后，再重试或重放。

## Node.js 版本过低或启动时出现 undici 错误

在启动 FlareTask 的终端运行 `node -v`。推荐 **Node.js 24**，最低版本为 22.19.0。使用 Node 20 启动 0.2.0 入门项目时，可能还没打开控制台就遇到 `undici` 的 `createZstdDecompress.bind` 报错。

无需重建已有项目。若已安装 nvm，在原项目目录运行以下命令。

```sh
nvm install 24
nvm use 24
node -v
npm run dev
```

如果已安装项目依赖，也可以运行 `npx node@24 packages/local/dist/index.mjs dev`，仅本次启动使用 Node.js 24，默认版本保持不变。

## 先检查入门项目

若 `npm create` 因版本检查未通过而没有创建项目，切换到 Node.js 24 后按[快速入门](./quickstart)重试。若新项目的目标目录已存在，请换一个新目录名。若项目已创建但安装依赖失败，检查 npm 网络连接后在项目目录运行 `npm install`。使用 ZIP 时，解压后也需要这一步。

在项目目录运行 `npm run demo`。该命令会在打印结果后退出。要保持控制台开启，请运行 `npm run dev` 或 `npm run tour`，打开本次会话打印的链接。重新启动前先停止该目录中的其他会话。需要归档本地历史时，停止启动器并运行 `npm run reset`。

## 获取运行详情、日志和产物

在服务端设置 `TASK_PLATFORM_API_URL`、`TASK_PLATFORM_API_KEY` 和 `RUN_ID`，使用同一项目环境的凭证。

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/runs/$RUN_ID"
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/runs/$RUN_ID/logs"
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/runs/$RUN_ID/artifacts"
```

详情读取调度器状态，列表和死信记录依赖异步索引，短时间内可能不同步。托管和自托管执行器在尝试结束后批量上传最多 500 条日志，日志接口一次读取最多 50 个 R2 分块。开发机输出优先查看本地终端。产物下载链接过期时重新请求产物列表。

## 从状态缩小范围

| 现象 | 优先检查 |
| --- | --- |
| `waiting_release` | 目标版本是否就绪。超过等待窗口会出现 `RELEASE_WAIT_TIMEOUT` |
| `scheduled` | 核对计划时间及客户端时区。SDK 的 `DELAYED` 过滤器对应此状态 |
| `queued` | 执行器是否连接了同一个池，是否有空闲槽位，队列或并发键是否饱和 |
| `leased` | 等待执行器确认。托管确认窗口为 45 秒，自托管和开发机为 20 秒 |
| `running` 长时间无结果 | 检查外部请求超时、心跳和父子任务等待关系。使用 `triggerAndWait` 的父任务仍占槽，检查子任务的可用容量 |
| `waiting` | 检查 `waitingFor.kind` 和 `waitDeadlineMs`。工作流已释放名额，等待定时器、事件或子任务唤醒 |
| `retry_wait` | 上一次尝试失败，正在等待退避计时结束 |
| `failed` | 查看 `error.code`、`error.message`、`attemptCount` 和对应版本的 `retry` 配置 |

## 工作流没有恢复

重新发送前先看[运行详情](./runs)。若正在等事件，核对名称、原始 `waitKey` 与 `waitingFor`。[事件响应](./http-runs)中 `accepted: false` 可能表示原来的等待已过期或被替换。提前接收的事件会缓存到匹配的等待出现。审批只接受 `true` 或 `false`。遇到网络错误时，使用原始内容和幂等键重试。

| 代码 | 处理方法 |
| --- | --- |
| `WORKFLOW_UNSUPPORTED` | 同步升级 SDK、CLI、控制面和执行器。重新构建，确认发布清单中对应任务带有 `workflow: true` |
| `WORKFLOW_BLOCKING_WAIT` | 将工作流内的 `triggerAndWait` 改为 `await ctx.run(child, input)` |
| `WORKFLOW_REPLAY_ERROR` | 排查步骤重名、缺失 `await`、并发操作和不稳定的分支条件。检查等待期间本地开发代码是否发生变化 |
| `WORKFLOW_EVENT_TIMEOUT` | 核对投递时间，若允许过期，在工作流内捕获 `WorkflowEventTimeoutError` |
| `WORKFLOW_CHILD_FAILED` | 查看子任务运行详情与重试策略。可捕获 `WorkflowChildError` 处理失败分支 |

## 请求被拒绝或执行中断

| 代码 | 处理方法 |
| --- | --- |
| `401` 或 `403` | 核对 API Key 所属环境、只读令牌作用范围和 Runner 凭证。`POOL_NOT_AUTHORIZED` 还需核对池类型与项目白名单 |
| `404 RELEASE_NOT_FOUND` 或 `TASK_NOT_IN_RELEASE` | 检查默认版本、指定版本和任务 ID，必要时重新发布 |
| `409 IDEMPOTENCY_CONFLICT` | 同一幂等键已绑定其他任务或输入。核对业务事件及序列化后的请求，不要盲目换键 |
| `409 RUNNER_ALREADY_CONNECTED` | 同池已有同名连接。停掉重复进程，或为每台机器登记独立 ID |
| `410 RELEASE_DEPRECATED` | 显式指定的版本已停止接单，切换到 `ready` 版本 |
| `ACK_TIMEOUT`、`LEASE_EXPIRED` | 检查冷启动、WebSocket 断线、HTTP 回调及心跳。旧租约的迟到结果会被拒绝 |
| `SUPERVISOR_BOOTSTRAP_ERROR`、`AGENT_EXECUTION_ERROR` | 检查签名下载、R2 归档、摘要、原生依赖架构和缓存目录权限 |
| `SCHEMA_VALIDATION_ERROR` | 在生产者修正输入并重新触发。相同错误不会自动重试 |

## 控制重试

默认最多尝试 3 次，含首次运行。默认采用指数退避，初始间隔 2 秒，倍数 2，基础间隔上限 120 秒，并额外加入随机抖动。需要固定节奏时，在任务定义中设置 `retry`。

```ts
import { task } from "@flaretask/sdk"

export const refresh = task({
  id: "cache.refresh",
  retry: {
    maxAttempts: 3,
    backoff: "fixed",
    initialDelayMs: 5000,
    randomize: false,
  },
  async run(input: { key: string }) {
    return { key: input.key }
  },
})
```

`AbortTaskRunError` 和 `catchError` 返回的 `{ skipRetrying: true }` 会停止后续尝试。外部系统中的写操作仍需业务幂等保护，尤其是请求已经送达但执行器丢失响应的情况。

## 处理死信

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/dlq"
```

接口返回当前项目环境最近的 100 条死信。先检查原版本是否仍可用、业务数据是否已写入，再选择恢复方式。

**重放默认沿用原始输入和原版本，创建新的运行。** 执行池、队列、并发键和标签随原运行保留。请先确认重复执行不会产生不必要的外部操作。

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/runs/$RUN_ID/replay"
```

如果修复在当前默认版本中，可以调用 `runs.replay(runId, { releaseMode: "latest" })`。需要修正数据时，用 `input` 指定完整替代输入。若已存输入不可用，先在业务系统核实原始数据，再提供替代值。保存新旧运行 ID，详见[重放错误和请求参数](./http-runs)。

## 常见限制

| 参数 | 范围或行为 |
| --- | --- |
| 单次任务超时 | 1 至 604800 秒，默认 300 秒 |
| 租约 | 15 至 600 秒，默认 60 秒。执行器需要持续续租 |
| `maxAttempts` | 1 至 20 次 |
| 输入 | JSON 编码超过 128 KiB 时转存 R2，确认执行器可以读取签名地址 |
| 标签 | 每次运行最多 16 个，每个 1 至 64 个字符 |
| 幂等键 | 1 至 256 个字符，默认有效 7 天 |

遇到构建或连接失败，继续查看[项目配置](./config)与[执行器接入](./runners)。
