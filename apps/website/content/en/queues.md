# Concurrency, delays, and idempotency

A queue limits access to a shared resource. Add a concurrency key to isolate customers and an idempotency key to recognize repeated submissions of the same event.

## Limit a shared queue and each customer

This task allows four concurrent indexing jobs, with just one active job per workspace. Put the definition in `workers/indexing.ts`.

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

Pass `concurrencyKey` explicitly when submitting the task. The current builder records `concurrency.limit` in the manifest. The control plane does not execute the definition's `key` function.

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

Queue names support letters, digits, dots, underscores, colons, and hyphens. Multiple tasks can reuse a `queue` definition. Queue and per-key limits range from 1 to 10000.

The scheduler checks both limits. Leased, running, and cancelling runs occupy slots. Runs in `retry_wait` and [workflows](./workflows) in `waiting` release both queue and per-key capacity. They compete for slots again when queued. Other runs with the same key can execute during a wait. Counts apply within a project, environment, and scheduler shard. Different tasks using the same name or key share the count. Multiple shards enforce independent limits. A concurrency limit alone cannot enforce a requests-per-second quota.

Use `queue: "indexing"` or `queue: indexing` when triggering to override the default queue. The control plane looks up the limit for that name in the release manifest. A new name has no inherited limit. Reuse one definition across all tasks sharing a queue.

## Schedule a one-time delay

```ts
import { tasks } from "@flaretask/sdk"

const input = { rows: [1, 3] }
await tasks.trigger("report.summary", input, { delay: "1h30m" })

const tomorrow = new Date(Date.now() + 86_400_000)
await tasks.trigger("report.summary", input, { runAt: tomorrow, tags: ["report"] })
```

`delay` accepts seconds, `"500ms"`, `"25s"`, `"2m"`, `"24h"`, `"3d"`, `"1w"`, and compound durations, as well as a `Date` or ISO timestamp. Use `runAt` for a specific point in time. The legacy `delaySec` field uses whole seconds. Choose one time field per request.

A run becomes eligible when the delay expires. The actual start depends on capacity and concurrency limits. A time in the past makes the run eligible immediately. Find pending runs using the `DELAYED` filter in [`runs.list`](./runs). For recurring work, use [Cron](./schedules).

## Choose an idempotency key

Within a project and environment, give each business event a stable key such as `index.batch:workspace-7:batch-12`. Preserve the task ID and exact serialized input when retrying a request.

| Situation | Result |
| --- | --- |
| No key provided | Each submission receives a fresh key |
| Active key, same task and input, original run retained | Returns the original `runId` and release with `deduplicated: true` |
| Active key, different task or input hash | HTTP 409 with `IDEMPOTENCY_CONFLICT` |
| Expired key | A new run can be created even while the original is active |

The window starts when the run is created and defaults to 7 days. Set `idempotencyKeyTTL` to a duration string or seconds, or use `idempotencyKeyTtlSec` for whole seconds. The maximum is 365 days. The scheduler retains the original run through this window, even if it exceeds the usual retention period. Use a unique constraint in your own database for long-term deduplication.

The input hash depends on serialized JSON. Even a change in property order can cause a conflict. Changing tags, the delay, or the queue does not update an existing run. To reschedule, confirm that the original was cancelled and submit with a fresh key.
