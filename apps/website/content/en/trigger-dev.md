# Migrate from Trigger.dev

FlareTask intentionally uses familiar TypeScript primitives (`task`, `schemaTask`, `queue`, `schedules.task`, `tasks.trigger`, `runs.retrieve`), so moving an existing Trigger.dev v3 job onto your own Cloudflare account usually takes just a few small edits.

## 1. Concept & API mapping cheat sheet

| Trigger.dev v3 pattern | FlareTask equivalent | Key difference to check |
| --- | --- | --- |
| `task({ id, run })` | `task({ id, run })` from `@flaretask/sdk` | Identical shape; `ctx` is passed as the second argument `run(payload, ctx)` |
| `schemaTask({ id, schema, run })` | `schemaTask({ id, schema, run })` | Supports both Zod 3 and Zod 4 |
| `queue({ name, concurrencyLimit })` | `queue({ name, concurrencyLimit })` | Identical! Add `concurrency: { key: fn, limit }` on the task for per-customer limits |
| `schedules.task({ id, cron, run })` | `schedules.task({ id, cron: { pattern, timezone }, run })` | Declarative Cron synced automatically on `flaretask deploy` |
| `tasks.trigger<typeof myTask>(id, payload)` | `tasks.trigger<typeof myTask>(id, payload, options)` | Returns `{ id, runId, releaseId, deduplicated }` |
| `myTask.triggerAndWait(payload)` | **`await ctx.run(childTask, payload)`** inside a [`workflow()`](./workflows) *(or `triggerAndWait` in a regular `task`)* | `workflow()` + `ctx.run` frees the parent container slot while waiting! |
| `wait.for({ hours: 24 })` / waitpoints | **`await ctx.sleep("24h")`**, **`ctx.waitForEvent`**, **`ctx.waitForApproval`** in `workflow()` | Checkpointed in Cloudflare Durable Objects with zero idle container cost |
| `AbortTaskRunError` / `retry.onThrow` | `AbortTaskRunError` / `retry.onThrow` from `@flaretask/sdk` | Identical imports and behavior |
| Trigger.dev Cloud environment variables | [FlareTask runtime secrets](./secrets) (`npm run dashboard` → **Secrets** or `flaretask secrets sync`) | Encrypted in your own Cloudflare D1 database |

## 2. Side-by-side task port example

Start with a non-destructive task whose output you can compare before switching production traffic. Inside a FlareTask project (`npm create flaretask@latest my-jobs` or your app’s `workers/` folder), port the handler by swapping the package import to `@flaretask/sdk`:

```ts
import { queue, schemaTask } from "@flaretask/sdk"
import { z } from "zod"

const reports = queue({ name: "reports", concurrencyLimit: 4 })

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
    decimals: z.number().int().min(0).max(4).default(2),
  }),
  queue: reports,
  maxDuration: "30s",
  retry: { maxAttempts: 3, initialDelayMs: 1000 },
  async run({ rows, decimals }, ctx) {
    ctx.logger.info("Summarizing report", { count: rows.length })
    const mean = rows.reduce((sum, row) => sum + row, 0) / rows.length
    return { count: rows.length, mean: mean.toFixed(decimals) }
  },
})
```

Test it locally first with `npm run dev` (and run `npm run tour` if you want to preview batches, retries, cancellations and approvals locally), then deploy to your Cloudflare account with `npm run deploy`.

## 3. Update your server caller

Install `@flaretask/sdk` on your web server (supports Node.js 20, 22 and 24), set `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` from `npm run env`, and update the import:

```ts
import { tasks } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function submitReport(reportId: string, revision: number, rows: number[]) {
  const run = await tasks.trigger<typeof summary>(
    "report.summary",
    { rows },
    {
      idempotencyKey: `report:${reportId}:v${revision}`,
      idempotencyKeyTTL: "24h",
    },
  )
  return run.runId
}
```

## 4. Safe cutover checklist

1. **Sync runtime secrets first**: Upload any API keys or `DATABASE_URL` your task needs in `npm run dashboard` → **Secrets** (or `npx flaretask secrets sync --env-file .env.tasks --pools cloudflare`).
2. **Convert long sleeps or approvals to `workflow()`**: If an existing job uses multi-hour waits or child task orchestration, change `task({ ... })` to [`workflow({ ... })`](./workflows) and replace `wait.for` / `triggerAndWait` with `ctx.sleep` / `ctx.run` so paused runs release container capacity.
3. **Cut over callers gradually**: Let existing in-flight runs finish on Trigger.dev while routing new submissions to FlareTask.
4. **Switch Cron schedules once**: Disable the old Trigger.dev schedule right before enabling the replacement Cron task on FlareTask, then confirm `next_fire_ms` in the **Schedules** tab of `npm run dashboard`.
