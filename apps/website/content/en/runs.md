# Check status & results

Once `tasks.trigger(...)` gives you a `runId`, you have two easy ways to check progress and read the returned output:
- **`runs.retrieveOutput(runId)`** (or **`runs.retrieve(runId)`**) — Non-blocking status check (`retrieveOutput` also downloads and SHA-256-verifies outputs larger than `128 KiB` from R2 automatically). Best for **web pages and Next.js Server Actions** polling progress every 1–2 seconds.
- **`runs.wait(runId)`** (or **`tasks.triggerAndWait(...)`**) — Waits via event-driven long-polling until the job finishes and returns the unwrapped output directly. Best for **scripts, CLI tools or short backend flows**.

## 1. Poll current status (`runs.retrieveOutput` & `runs.retrieve`)

Use `runs.retrieveOutput(runId)` in an API route or Server Action to check a run’s current state and read its unwrapped output (whether small inline JSON or a `>128 KiB` R2 payload) once `status === "succeeded"`:

```ts
import { runs } from "@flaretask/sdk"

export async function checkRun(runId: string) {
  const { run, status, output, error } = await runs.retrieveOutput(runId)

  return {
    status,
    attempts: run.attemptCount,
    output,
    error: error?.message ?? null,
  }
}
```

*(Need raw metadata without downloading large R2 outputs yet? Call `const run = await runs.retrieve(runId)` first, and pass `runs.retrieveOutput(run)` later when you want the payload.)*

### Understanding run statuses

Most runs go straight from `queued` → `leased` → `running` → `succeeded`:

| Status | Is it finished? | Plain-English meaning |
| --- | --- | --- |
| `scheduled` | No | Waiting for a future `delay` or `runAt` start time |
| `queued` | No | Ready to run, waiting for a free container or queue slot |
| `leased` | No | Assigned to a container that is starting up |
| `running` | No | Actively executing your `run()` function right now |
| `retry_wait` | No | Last attempt failed; waiting a few seconds before retrying |
| `waiting` | No | A [workflow](./workflows) is paused for a timer, webhook or approval (uses zero container slots) |
| `cancelling` | No | Stop signal sent; waiting for the process to exit |
| `waiting_release` | No | Waiting for a newly deployed release to finish preparing |
| **`succeeded`** | **Yes** | Completed successfully—`run.output` is ready |
| **`failed`** | **Yes** | All retry attempts exhausted (or `AbortTaskRunError` / invalid schema)—check `run.error` |
| **`cancelled`** | **Yes** | Stopped via `runs.cancel(runId)` or the Dashboard |

*(Run details stay hot in the scheduler for 7 days and remain queryable—including full inline or R2-signed `output`, `concurrencyKey` and `parentRunId`—from the D1 archive index for up to 30 days.)*

## 2. Wait for the final output (`runs.wait` & `triggerAndWait`)

When writing a script, backend worker or test where you just want to `await` the final answer—including automatic download of large `>128 KiB` R2 outputs—use `runs.wait`:

```ts
import { runs, type TaskOutput } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function waitForMean(runId: string) {
  const result = await runs.wait<TaskOutput<typeof summary>>(runId, {
    maxWaitMs: 60_000,
  })

  if (result.ok) {
    return result.output.mean
  }
  throw new Error(`${result.error.code}: ${result.error.message}`)
}
```

- You can also combine trigger + wait in one call with `await tasks.triggerAndWait<typeof summary>("report.summary", { rows: [2, 3] }, { maxWaitMs: 60_000 })`.
- If `maxWaitMs` or an `AbortSignal` (`signal`) stops your local wait early, the task continues running safely on Cloudflare and you can check the same `runId` later.
- Inside a [`workflow()`](./workflows), always use `await ctx.run(childTask, input)` instead of `triggerAndWait` so the parent frees its container slot while waiting!

## 3. List and filter runs (`runs.list`)

Search recent runs by `taskId`, `status` or `tag`—either one page at a time or with `for await` auto-pagination:

```ts
import { runs } from "@flaretask/sdk"

// Fetch the 20 newest failed runs for one task
const page = await runs.list({
  taskId: "email.welcome",
  status: ["failed"],
  pageSize: 20,
})
console.log(page.data.map(r => ({ id: r.id, errorCode: r.errorCode })))

// Or stream up to 100 runs matching a tag
for await (const item of runs.list({ tag: "customer:acme", limit: 100 })) {
  console.log(item.id, item.status, item.createdAt.toISOString())
}
```

*(Because `runs.list` queries an asynchronous search index, always call `runs.retrieve(runId)` when you need instantaneous state on one specific run.)*

## 4. Cancel or replay a run

```ts
import { runs } from "@flaretask/sdk"

// Stop an active or queued run
await runs.cancel(runId)

// Create a brand-new run with the original input against your latest deployed code
const replayed = await runs.replay(runId, { releaseMode: "latest" })
console.log("New run ID:", replayed.runId)
```

- **Cancel** sends an abort signal to `ctx.signal` and prevents further retries (already-completed runs simply return their existing status).
- **Replay** always creates a **new `runId`**. Pass `{ releaseMode: "latest" }` to run against newly deployed bug fixes, or pass `{ input: { rows: [4, 8] } }` to replace the original payload.

> [!DETAILS] Advanced: waking a paused workflow with `runs.sendEvent`
> When a [workflow](./workflows) pauses at `ctx.waitForEvent("paid")` or `ctx.waitForApproval("publish")`, your webhook route or admin endpoint can wake it up with `runs.sendEvent`:
>
> ```ts
> // From a verified Stripe webhook handler:
> await runs.sendEvent(runId, "paid", { invoiceId: "inv_123" }, {
>   idempotencyKey: stripeEventId,
> })
> ```
>
> For human approvals (`ctx.waitForApproval`), pass `true` or `false` as the data together with `waitKey: run.waitingFor.key`—see [Workflows & approvals](./workflows).
