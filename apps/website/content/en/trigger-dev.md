# Migrate a task from Trigger.dev

Start with one job whose output you can compare without sending messages, charging customers or changing production data. Keep the existing schedule and callers in place until you have checked the FlareTask result.

## Run a reference case

Follow the [quickstart](./quickstart) to create a separate TypeScript project with `npm create flaretask@latest my-jobs`. Run `npm run dev` inside `my-jobs`, then open the Dashboard link from the terminal. For `report.summary` with rows `[2, 3]`, verify that the mean is `"2.50"`.

List the old task's ID, input schema, output, time limit, retry policy, queue, secrets, schedules and callers. Identify any steps that send external requests. Move the calculation into a plain TypeScript function so you can test both handlers against the same inputs.

## Port a handler

For a report task, replace `workers/report.ts` in the starter with the following implementation. Keep the export name and ID so the existing `trigger.ts` can call it. The example adds a queue and an explicit retry budget.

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

Save and check the new run. Try `rows: []` in `trigger.ts` and verify `SCHEMA_VALIDATION_ERROR` in the Dashboard. Restore the original input. For a one-shot check after closing the local session, run `npm run typecheck` and `npm run demo`.

## Map the behavior you use

| Existing behavior | FlareTask equivalent and what to verify |
| --- | --- |
| Task registration | Export `task`, `schemaTask` or `workflow` from a configured directory. Use literal IDs. Confirm discovery with `npm run scan` |
| Submit from server code | Use `tasks.trigger<typeof summary>("report.summary", input, options)`. Store the returned `runId` with your business record |
| Submit a batch | Submit a bounded group of independent triggers with a key per item. Persist each accepted ID so a partial failure can be retried safely |
| Wait for a child | In a [workflow](./workflows), use `await ctx.run(child, input)` to release capacity. An ordinary task using `triggerAndWait` holds its slot and can block a child sharing a one-slot queue |
| Pause for a timer or approval | Use workflow operations `ctx.sleep`, `ctx.waitForEvent` and `ctx.waitForApproval`. Keep waits sequential and outside steps. Use the original wait key when approving |
| Concurrency by customer | Set a limit and pass `concurrencyKey` explicitly at submission. [Queue limits](./queues) apply per scheduler shard |
| Cron | Declare [schedules](./schedules) with the intended time zone. Check the next firing time after promoting the release |
| Failures | Count the initial attempt in `maxAttempts`. Check the time limit, backoff and cancellation behavior against the old policy |
| Monitor progress | Use [run detail](./runs), `runs.wait` or the [Dashboard](./dashboard). Translate status strings explicitly in your application |

Run `npm run tour` to see a batch, retries, a cancelled job and an approval. The daily handler runs manually during the tour. Verify the actual schedule independently.

## Move a caller

Publish the task to a test environment. Configure the [server SDK](./trigger) with its own URL and key. For the starter's deployment, set `TASK_PLATFORM_RELEASE_ID` to the ID in `.flaretask/release.json`. Keep the project key on the server.

```ts
import { tasks } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function submitReport(id: string, revision: number, rows: number[]) {
  const run = await tasks.trigger<typeof summary>(
    "report.summary",
    { rows },
    { idempotencyKey: "report:" + id + ":" + revision, idempotencyKeyTTL: "24h" },
  )
  return run.runId
}
```

Use a new revision when input changes. Each system tracks its own idempotency keys and run IDs. For writes, also enforce uniqueness at the destination using a business ID shared by both implementations.

## Cut over and roll back

1. Compare results for valid, invalid and repeated requests. Test an intentional failure and a cancellation. Compare expected external effects with recorded effects.
2. Provision [runtime secrets](./secrets) for the target pool. Check the release, queue limits and permissions in an isolated environment.
3. Route a small group of new requests to FlareTask. Keep a record of which system owns each request. Let existing runs and approvals finish where they started.
4. For scheduled work, stop the previous schedule before enabling the replacement. Verify the next occurrence and account for any missed interval.
5. If needed, route new requests back. Reconcile in-flight work before resubmitting anything. A [release rollback](./deployment) affects new runs and cannot reverse external writes.
