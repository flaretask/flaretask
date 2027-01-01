# 管理运行记录

一次触发创建一条运行记录，同一次运行可能有多次执行尝试。用 `runs.retrieve` 查当前状态，用 `runs.wait` 等最终结果，用 `runs.list` 查询一组记录。

## 查询单次运行

以下示例使用[服务端默认客户端](./trigger)。保留 `trigger` 返回的完整 `runId`，原样传给 API。

```ts
import { runs } from "@flaretask/sdk"

export async function inspect(runId: string) {
  const run = await runs.retrieve(runId)
  if (run.output?.kind === "inline") return run.output.json
  if (run.output?.kind === "r2") return { sizeBytes: run.output.sizeBytes }
  return { status: run.status, attempts: run.attemptCount, code: run.error?.code }
}
```

详情包含 `taskId`、`releaseId`、`projectId`、`environment`、`pool`、`queueName`、`concurrencyKey`、`parentRunId`、`tags`、`attemptCount` 和 `maxAttempts`。`createdAtMs`、`updatedAtMs`、`scheduledForMs` 使用毫秒时间戳。`output` 是内联 JSON 或对象存储引用，尚无输出时为 `null`。

| 状态 | 含义 |
| --- | --- |
| `waiting_release` | 已接受，等待指定版本就绪 |
| `scheduled` | 尚未到指定时间 |
| `queued` | 等待空闲资源或并发名额 |
| `leased` | 已分配给执行器，等待确认 |
| `running` | 执行器已确认 |
| `waiting` | 工作流已暂停，当前没有执行租约 |
| `retry_wait` | 等待下一次尝试 |
| `cancelling` | 正在取消，尚未确认终止 |
| `succeeded`、`failed`、`cancelled` | 三种终态，分别表示成功、失败和已取消 |

## 查看暂停的工作流

用 `runs.list({ status: "waiting" })` 找到暂停的运行，再用 `runs.retrieve(runId)` 获取最新详情。[工作流](./workflows)会包含 `workflow: true`。等待期间，`waitDeadlineMs` 表示 Unix 毫秒截止时间，无截止时间时为 `null`。

| `waitingFor.kind` | 其他字段 |
| --- | --- |
| `sleep` | `key` 和最早可唤醒的时刻 `untilMs` |
| `event` | `key`、`name`、可选的 `timeoutMs`。需要人工审批时还会带有 `approval: true` |
| `child` | `key` 和子任务的 `runId`。可用该 ID 查看子任务详情 |

在具有 `runs:write` 权限的服务端调用 `runs.sendEvent(runId, name, data, { idempotencyKey, waitKey })`，独立客户端的 `client.sendEvent` 接收相同参数。将原始 `waitingFor.key` 作为 `waitKey` 传入，可精确指定当前等待。省略此字段则允许[提前投递](./http-runs)。唤醒保留原运行 ID 和 `attemptCount`。显式调用 `runs.replay` 会创建一条历史独立的新运行。

## 等待结果

`runs.wait` 会对同一个 ID 发起长轮询。成功时 SDK 解包内联输出，或通过签名链接读取对象存储中的 JSON。泛型只影响 TypeScript 类型。

```ts
import { runs, type TaskOutput } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function readReport(runId: string) {
  const result = await runs.wait<TaskOutput<typeof summary>>(runId, {
    pollTimeoutSec: 10,
    maxWaitMs: 60_000,
    signal: AbortSignal.timeout(65_000),
  })
  if (result.ok) return result.output.mean
  throw new Error(result.error.code + " " + result.error.message)
}
```

- `pollTimeoutSec` 控制单次轮询，默认 20 秒。SDK 将其限制在 1 到 30 秒，当前服务端单次最多等待 25 秒。
- `maxWaitMs` 控制累计等待时间，默认没有上限。超时会中止轮询、响应读取和结果下载。使用 `triggerAndWait` 时，取得运行 ID 后开始计时。
- `signal` 可以中断轮询。停止等待后，远端运行仍会继续。

任务失败或取消时得到 `{ ok: false, id, runId, error }`。错误含 `code`、`message`、`retryable`，还可能提供 `stack` 和 `exitCode`。网络异常、等待超时、读取输出失败会抛出异常。请求方仍可凭原 ID 再次查询。

## 筛选与分页

`runs.list` 读取异步更新的索引，可能看不到最新的中间状态。只筛选 `scheduled` 时按计划时间升序，其他查询按创建时间降序。需要确认单条运行的状态时使用 `retrieve`。

```ts
import { runs } from "@flaretask/sdk"

const filter = { taskId: "report.summary", tag: "report" }
const page = await runs.list({ ...filter, pageSize: 20 })
if (page.nextCursor) {
  const next = await runs.list({ ...filter, pageSize: 20, cursor: page.nextCursor })
  console.log(next.data.map(run => run.id))
}

for await (const run of runs.list({
  ...filter,
  status: ["DELAYED", "QUEUED"],
  pageSize: 25,
  limit: 100,
})) {
  console.log(run.taskIdentifier, run.delayedUntil?.toISOString(), run.tags)
}
```

`status` 可传单值或数组。可用别名包括 `DELAYED`、`QUEUED`、`EXECUTING`、`COMPLETED`、`FAILED`、`CANCELED` 和 `CANCELLED`。返回的状态仍是小写值。`tag` 精确匹配一个标签。

直接 `await` 返回 `{ data, nextCursor }`。`pageSize` 优先于 `limit`，每页默认 50 条，最多 200 条。继续翻页时创建新查询并传入 `cursor`，同一查询对象的 `nextPage()` 会复用首次请求。`for await` 自动翻页，`limit` 限制总条数。列表随运行状态变化，跨页处理时可按 `id` 去重。

列表中的 `createdAt` 和 `updatedAt` 是 `Date`，`delayedUntil` 是 `Date` 或 `null`。列表提供 `errorCode`，完整错误与输出请查详情。

## 取消和重放

```ts
import { runs } from "@flaretask/sdk"

export async function stop(runId: string) {
  const current = await runs.cancel(runId)
  if (current.status === "cancelling") {
    await runs.wait(runId, { maxWaitMs: 30_000 })
  }
  return (await runs.retrieve(runId)).status
}

export async function replay(runId: string) {
  const next = await runs.replay(runId)
  return next.runId
}
```

取消已结束的运行会返回原终态。取消无法撤回已经发出的邮件或写入的数据。

**重放会创建新的运行。** 默认沿用原始输入、任务、版本、执行池、队列、并发键和标签。用 `runs.replay(runId, { releaseMode: "latest" })` 选择当前默认版本。传入 `input` 可以替换整份输入，例如 `runs.replay(runId, { input: { rows: [4, 8] } })`。重放前先检查已发生的外部操作。

独立客户端的对应方法是 `client.getRun` 或 `client.retrieveRun`、`client.waitForRun`、`client.listRuns`、`client.cancelRun` 和 `client.replayRun`。`retrieve(runId, { publicAccessToken })` 可以使用单条运行的只读令牌，取消和重放需要项目凭据。
