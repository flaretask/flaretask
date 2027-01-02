# Define tasks & Zod validation

A task is an exported TypeScript definition with a stable string `id` and an `async run(input, ctx)` function. Export tasks from your `workers/` folder and FlareTask discovers, bundles and runs them automatically.

- Use **`task()`** when input comes from your own trusted server code.
- Use **`schemaTask()`** when you want automatic runtime validation and default values with **Zod** (both Zod 3 and Zod 4 work out of the box).
- Need to pause for hours, wait for a webhook or request human approval? Use [`workflow()`](./workflows), which accepts the same options.

## 1. Write a basic `task()`

Create a file inside `workers/`, such as `workers/report.ts`. Your `run` function receives `(input, ctx)` and returns any JSON-serializable value:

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

## 2. Validate inputs and fill defaults with `schemaTask()`

Adding a Zod `schema` checks incoming JSON before `run` executes and fills in optional defaults (like `decimals: 2` below):

```ts
import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
    decimals: z.number().int().min(0).max(4).default(2),
  }),
  maxDuration: "2m",
  retry: { maxAttempts: 3 },
  async run({ rows, decimals }) {
    const sum = rows.reduce((total, n) => total + n, 0)
    return {
      count: rows.length,
      mean: (sum / rows.length).toFixed(decimals),
    }
  },
})
```

If a caller passes `{ rows: [] }`, FlareTask fails the run immediately with `SCHEMA_VALIDATION_ERROR` without wasting retries.

> [!TIP] Validate forms before triggering if you want instant UI errors
> Because tasks run asynchronously in the background, `tasks.trigger` returns a `runId` first and Zod validates inside the worker. If you also want instant form error messages in an HTTP response, export your `z.object(...)` schema and call `.safeParse()` in your API route too.

## 3. Share input and output types with your app

When your app and `workers/` live in the same repository, use `import type` so TypeScript checks your inputs and return values without bundling worker code into your web server:

```ts
import { tasks, type TaskOutput, type TaskPayload } from "@flaretask/sdk"
import type { summary } from "./workers/report"

type SummaryInput = TaskPayload<typeof summary>
type SummaryResult = TaskOutput<typeof summary>

export async function runSummaryAndWait(input: SummaryInput): Promise<SummaryResult> {
  const result = await tasks.triggerAndWait<typeof summary>("report.summary", input)
  if (!result.ok) throw new Error(result.error.message)
  return result.output
}
```

*(Because `decimals` has `.default(2)` in the Zod schema, `TaskPayload<typeof summary>` automatically makes `decimals` optional for callers while guaranteeing it is a `number` inside `run`!)*

## 4. All task options

Every field except `id` and `run` (plus `schema` on `schemaTask`) is optional. Project-wide defaults set in [`task.config.ts`](./config) apply automatically whenever you omit a setting on an individual task.

| Option | Default & behavior |
| --- | --- |
| `id` | **Required.** Unique task name (`1–128` characters using letters, digits, `.`, `_`, `-`), written as a string literal like `"email.welcome"` |
| `run(input, ctx)` | **Required.** Async handler taking JSON-serializable input and returning a JSON-serializable result |
| `schema` | **Required on `schemaTask`** (optional on `workflow`). Any Zod 3 or Zod 4 schema supporting synchronous `.safeParse()` |
| `maxDuration` | Per-attempt time limit. Defaults to `"5m"` (`300` seconds), configurable from `"1s"` up to `"7d"` (`604,800` seconds) |
| `retry` | Automatic retry settings—defaults to `3` attempts with exponential backoff. See [Logs, files & retries](./runtime) |
| `queue`, `concurrency` | Limit parallel runs across a shared queue or per customer key. See [Concurrency & delays](./queues) |
| `pool` | Defaults to `"cloudflare"` (Cloudflare managed execution). Set `"worker"` to run natively in a Cloudflare Worker V8 Isolate (`$0` I/O wait), or `"self-hosted:<name>"` for [your own servers](./runners) |
| `machine` | Container memory & concurrency tier: `"io"` *(default for Worker tasks, or 16-lane I/O multiplexing on Container fallback)*, `"lite"` *(256 MiB / 1/16 vCPU, 4× cheaper than `basic`)*, `"basic"` *(default, 1 GiB / 1/4 vCPU)*, or `"standard-1"` through `"standard-4"` |
| `runtime` | Execution engine: `"auto"` *(recommended — routes pure I/O tasks to Cloudflare Workers and native/heavy/`>15m` tasks to Containers)*, `"worker"` *(explicit Cloudflare Worker V8 Isolate — fails build fast if incompatible)*, `"node24-slim"` *(Cloudflare Container)*, or `"node22-slim"` / `"node22-media"` / `"node22-browser"` |
| `requiredCaps` | Optional string array (e.g. `["gpu", "ffmpeg"]`). Only self-hosted runners advertising all listed capabilities will pick up the run |
| `onStartAttempt`, `onSuccess`, `catchError`, `onFailure` | Lifecycle hooks around each attempt—see [Logs, files & retries](./runtime) |

> [!NOTE] Two rules for clean task discovery
> 1. **Export tasks directly with literal IDs** (`export const myTask = task({ id: "my.task", ... })`) inside `workers/` (or `src/trigger/`, or custom folders in [`task.config.ts`](./config)).
> 2. **Keep API calls and database connections inside `run()`**. During `flaretask build`, FlareTask imports your bundle once to inspect exported tasks—so top-level module code shouldn't connect to production databases or require secrets.
