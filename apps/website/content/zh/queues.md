# 并发、延迟和幂等

给共享资源设置队列上限，用并发键隔离不同客户的工作，用幂等键识别重复提交。三个设置可以一起使用，分别控制同时执行的数量、按业务对象排队的方式和重复请求的处理。

## 限制共享队列和单个客户的并发

下面的任务允许最多四个索引任务同时执行，同一工作区每次只处理一个操作。把任务定义放在 `workers/indexing.ts`。

```ts
import { queue, task } from "@flaretask/sdk"

type Batch = { workspaceId: string, documentIds: string[] }

export const indexing = queue({ name: "indexing", concurrencyLimit: 4 })

export const indexBatch = task({
  id: "index.batch",
  queue: indexing,
  concurrency: { key: (input: Batch) => input.workspaceId, limit: 1 },
  async run(input: Batch) {
    return { uniqueIds: [...new Set(input.documentIds)] }
  },
})
```

在提交端显式传入 `concurrencyKey`。当前构建器只把 `concurrency.limit` 写入发布清单，控制面不会执行定义中的 `key` 函数。

```ts
import { tasks, type TaskPayload } from "@flaretask/sdk"
import type { indexBatch } from "./workers/indexing"

export async function enqueueBatch(batchId: string, input: TaskPayload<typeof indexBatch>) {
  return tasks.trigger<typeof indexBatch>("index.batch", input, {
    concurrencyKey: "index:" + input.workspaceId,
    idempotencyKey: "index.batch:" + input.workspaceId + ":" + batchId,
    idempotencyKeyTTL: "24h",
  })
}
```

队列名支持英文字母、数字、点、下划线、冒号和连字符。多个任务可以使用同一份 `queue` 定义。队列和按键上限的可配置范围均为 1 到 10000。

调度器同时检查两个上限。已分配、运行中和正在取消的记录占用名额，`retry_wait` 状态和处于 `waiting` 的[工作流](./workflows)都会释放队列及并发键名额。重新排队时再次竞争名额。等待期间，其他使用同一并发键的运行可以执行。计数范围是同一项目、环境和调度分片，名称或键相同的不同任务会共享计数。多分片部署中请勿把它当作全局锁。队列控制并发数，无法保证每秒调用多少次。

触发时可用 `queue: "indexing"` 或 `queue: indexing` 覆盖默认队列。控制面根据发布清单里的同名队列查找上限。任意新名称不会自动继承原队列上限，建议为所有同名队列复用一个定义。

## 延迟到指定时间

```ts
import { tasks } from "@flaretask/sdk"

const input = { rows: [1, 3] }
await tasks.trigger("report.summary", input, { delay: "1h30m" })

const tomorrow = new Date(Date.now() + 86_400_000)
await tasks.trigger("report.summary", input, { runAt: tomorrow, tags: ["report"] })
```

`delay` 支持秒数、`"500ms"`、`"25s"`、`"2m"`、`"24h"`、`"3d"`、`"1w"` 和组合时长，也接受 `Date` 或 ISO 时间。`runAt` 适合表达固定时刻。旧字段 `delaySec` 按整数秒计算。一次请求只设置一个时间字段。

到期时运行进入可调度状态，实际开始时间还取决于容量和并发限制。已过去的时间会立即进入排队流程。通过 [`runs.list`](./runs) 的 `DELAYED` 筛选器查询待执行任务。周期任务使用 [Cron](./schedules)。

## 选择幂等键

同一项目和环境中，为同一个业务事件构造稳定的键，例如 `index.batch:workspace-7:batch-12`。重试请求要保持任务 ID 和序列化后的输入完全一致。

| 情况 | 结果 |
| --- | --- |
| 省略键 | 每次提交使用新键 |
| 键有效，任务和输入相同，原记录仍在 | 返回原 `runId` 和版本，`deduplicated` 为 `true` |
| 键有效，任务不同或输入哈希不同 | 请求失败，HTTP 409，`IDEMPOTENCY_CONFLICT` |
| 键过期 | 可创建新运行，原运行仍可能在执行 |

幂等期从创建运行时起算，默认 7 天。`idempotencyKeyTTL` 支持时长字符串或秒数，`idempotencyKeyTtlSec` 直接传整数秒，最多 365 天。在幂等期结束前，调度器会保留原运行记录，即使超过常规保留期。长期防重请把业务唯一约束保留在自己的数据库中。

输入哈希基于 JSON 序列化结果，对象字段顺序不同也可能造成冲突。更改标签、延迟或队列不会更新已存在的运行。需要改期时，确认原运行已取消，再使用新键提交。
