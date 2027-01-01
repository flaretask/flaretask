# Define a task

Export a task with a stable ID so FlareTask can run it by name. Use `task` for trusted input and `schemaTask` to validate data from forms, APIs, or webhooks at execution time.

Use [`workflow()`](./workflows) to wait for external events, approvals, timers or child tasks while freeing execution capacity. It supports the same task options and an optional Zod `schema`.

## Write a task

Put this example in `workers/report.ts`. The first argument to `run` contains the submitted data. The second is the context for this attempt. The return value becomes the run's output.

```ts
import { task } from "@flaretask/sdk"

export const countRows = task({
  id: "report.count",
  async run(input: { rows: number[] }, ctx) {
    ctx.logger.info("Counting rows", { count: input.rows.length })
    return { count: input.rows.length }
  },
})
```

TypeScript checks the shape of `rows` at typed call sites. Add runtime validation when the data comes from outside your application.

## Validate input with Zod

Add this definition to the same file. It validates input synchronously and supplies a default when the caller omits `decimals`. The starter includes Zod 4. In an existing project, declare `zod` as a direct dependency. The SDK supports both Zod 3 and 4.

```ts
import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
    decimals: z.number().int().min(0).max(4).default(2),
  }),
  async run({ rows, decimals }) {
    const sum = rows.reduce((total, n) => total + n, 0)
    return { count: rows.length, mean: (sum / rows.length).toFixed(decimals) }
  },
})
```

The input `{ rows: [2, 3] }` produces `{ count: 2, mean: "2.50" }`. An empty array can still yield a run ID because the executor calls `safeParse` after loading the task. Invalid input produces `SCHEMA_VALIDATION_ERROR`, skips the lifecycle hooks and `run`, and prevents automatic retries. To return immediate form errors in an HTTP response, reuse the schema before submitting the task.

## Share types with callers

Import just the task type in a server module at the project root. This keeps the task implementation and its dependencies out of the request handler. First [configure your server environment](./trigger).

```ts
import { tasks, type TaskPayload, type TaskOutput } from "@flaretask/sdk"
import type { summary } from "./workers/report"

type Input = TaskPayload<typeof summary>
type Output = TaskOutput<typeof summary>

export async function summarize(input: Input): Promise<Output> {
  const result = await tasks.triggerAndWait<typeof summary>("report.summary", input)
  if (!result.ok) throw new Error(result.error.message)
  return result.output
}
```

`Input` uses `z.input`, so callers can omit `decimals`. The handler receives `z.output`, where `decimals` is a number. TypeScript infers `Output` from the async function's return value. The generic checks the data types. The string ID must still match the deployed task.

## Task options

| Field | Behavior |
| --- | --- |
| `id` | Unique within a release. Use 1–128 letters, digits, dots, underscores, or hyphens |
| `run` | Async handler. Use JSON-serializable values for both input and output |
| `schema` | Required by `schemaTask`. Use a Zod schema that supports synchronous `safeParse` |
| `pool` | Defaults to `cloudflare`. Use `self-hosted:<poolId>` for your own runners |
| `runtime`, `machine` | Default to `node22-slim` and `basic`. The deployed execution environment determines available images and capacity |
| `requiredCaps` | Capability labels appear in the release manifest. Select a pool with the hardware your task needs |
| `maxDuration` | Per-attempt timeout, default 300 seconds. Accepts durations such as `"10m"` or seconds, from 1 to 604800 after rounding. Takes precedence over the legacy `timeoutSec` |
| `leaseDurationSec` | Execution lease, default 60 seconds, range 15–600. Active runners renew the lease |
| `queue`, `concurrency` | Configure [shared queues and per-key limits](./queues) |
| `retry` and lifecycle hooks | Set a [retry policy and handle success or failure](./runtime) |

Convert dates to ISO strings. For large files, call `ctx.artifacts.upload` and return the file ID and any metadata the caller needs.

## Discover and deploy

`flaretask scan` looks for `workers/` first and tries `src/trigger/` when that directory is absent. You can also configure multiple directories in `task.config.ts`.

```ts
import { defineConfig } from "@flaretask/sdk"

export default defineConfig({ dirs: ["./workers", "./src/jobs"] })
```

List only directories that exist. Use literal task IDs and export each task directly. Put external calls and database writes inside `run`. The `flaretask build` command loads the bundled modules to check exports, so top-level code runs at build time too. Review the manifest before running `flaretask deploy`.
