# Build a durable workflow

Use `workflow()` when a run needs to pause for a timer, an external event, a human decision or a child task. FlareTask stores the wait in a [Durable Object](./concepts) and frees the runner slot and queue capacity. It works on managed, self-hosted and development runners without a Cloudflare Workflows binding.

## Publish a report after approval

Save this file as `workers/publish.ts` alongside the [summary task](./tasks) in `workers/report.ts`. [Deploy](./deployment) both in one release. The workflow calculates a summary, allows a reviewer 24 hours to decide, then saves a file only if approved.

```ts
import { workflow, WorkflowEventTimeoutError } from "@flaretask/sdk"
import { summary } from "./report"

export const publishReport = workflow({
  id: "report.publish",
  async run(input: { rows: number[] }, ctx) {
    const report = await ctx.run(summary, input)
    try {
      const approved = await ctx.waitForApproval("publish", { timeout: "24h" })
      if (!approved) return { published: false, reason: "rejected" }
    } catch (error) {
      if (error instanceof WorkflowEventTimeoutError) {
        return { published: false, reason: "expired" }
      }
      throw error
    }

    const fileId = await ctx.step("save-report", async () => {
      const file = await ctx.artifacts.upload(
        "report.json", JSON.stringify(report), { contentType: "application/json" },
      )
      return file.id
    })
    return { published: true, fileId }
  },
})
```

`ctx.run` returns the child's typed output. The child runs on the parent's release and scheduler shard, with its own retry policy. A failed or cancelled child throws `WorkflowChildError` with `runId` and `error`. An expired event or approval throws `WorkflowEventTimeoutError` with `eventName`. Both errors end the workflow without an automatic retry if uncaught. In this example, rejection and timeout are handled outcomes, so the run succeeds with `published: false`.

## Start the workflow and record a decision

Configure the [server SDK](./trigger). Save the returned run ID with your report. When the run reaches `waiting`, open its [dashboard](./dashboard) details and choose **Approve** or **Reject**. To implement the same flow in your own application, use these server functions.

```ts
import { runs, tasks } from "@flaretask/sdk"
import type { publishReport } from "./workers/publish"

export async function requestPublication(rows: number[]) {
  const run = await tasks.trigger<typeof publishReport>("report.publish", { rows })
  return run.runId
}

export async function pendingReview(runId: string) {
  const run = await runs.retrieve(runId)
  const wait = run.waitingFor
  if (wait?.kind !== "event" || !wait.approval || wait.name !== "publish") return null
  return { runId, waitKey: wait.key, deadline: run.waitDeadlineMs }
}

export function submitReview(
  runId: string, waitKey: string, reviewId: string, approved: boolean,
) {
  return runs.sendEvent(runId, "publish", approved, {
    idempotencyKey: reviewId,
    waitKey,
  })
}
```

Authorize the reviewer against the report before showing the request or accepting a decision. Keep the project key on the server. Reading needs `runs:read` and sending an event needs `runs:write`. Save the `waitKey` shown to the reviewer and use that same key on submission. Fetching a fresh key at submit time could apply an old decision to a new request.

Check `accepted` on the [event response](./http-runs). If false, refresh the run. For network retries reuse the same review ID, decision and wait key. A duplicate of an accepted event returns `accepted: true` and `deduplicated: true`. Acceptance confirms delivery to the scheduler. Use [run details](./runs) to check the final outcome.

## Choose a workflow operation

| Operation | Behavior |
| --- | --- |
| `await ctx.step("price", loadPrice)` | Load once and reuse the committed JSON result on replay. `ctx.step.run` is an alias |
| `await ctx.sleep("30m")` | Pause for a duration. Numbers are seconds. A zero duration returns immediately |
| `await ctx.sleepUntil(new Date(input.startAt))` | Resume at or after a fixed timestamp. Past times return immediately |
| `await ctx.waitForEvent("paid", { timeout: "2d" })` | Receive JSON from a webhook handler or another service. Omit `timeout` to wait indefinitely |
| `await ctx.waitForApproval("publish")` | Receive `true` for approval or `false` for rejection. Accepts the same optional timeout |
| `await ctx.run(summary, input)` | Submit a child once, release capacity while waiting and return its output |

Use 1–128 ASCII letters, digits or `._:-` in event names. A timeout must be positive. Avoid reusing an approval name for unrelated events.

For example, a verified webhook handler can call `runs.sendEvent(runId, "paid", { invoiceId }, { idempotencyKey: webhookId })`. Without a `waitKey`, early events are buffered and consumed in arrival order by matching name. Give each delivery a stable key. Use a specific `waitKey` when a late signal must never satisfy a later wait. The generic in `ctx.waitForEvent<T>` only supplies a TypeScript type. Validate untrusted data before using it.

## Write code that can run again

Each wake starts `run` from the top in a fresh execution of the same logical attempt. The SDK reuses completed steps and waits. No local variable, open connection or in-memory timer survives suspension. A wake does not consume a retry. The [run ID](./runs) stays the same.

- Await one workflow operation at a time. Keep waits outside steps. Parallel calls with `Promise.all`, nested operations and unawaited operations can fail with `WORKFLOW_REPLAY_ERROR`.
- Keep wait order, event names, child IDs, serialized child inputs and branch decisions stable. Use input or checkpointed values for decisions involving time, randomness or external data.
- Give each step a unique, non-empty name per execution. Use a business ID in loops. Save small JSON values and return file IDs for large results.
- Put side effects in steps. A crash between a write and its checkpoint can repeat the write. Pass a stable idempotency key such as `ctx.runId + ":charge"` to the destination.
- Cancelling a workflow stops future resumes. An existing child continues independently. Use the child ID from `waitingFor.runId` while waiting for a child and [cancel it separately](./runs) if needed.

## Wait for a child in a regular task

Use `triggerAndWait` in an ordinary `task()` when you can reserve a slot for the parent. Inside a workflow, `triggerAndWait` throws `WORKFLOW_BLOCKING_WAIT`. Use `ctx.run` there.

Save this task in `workers/export.ts` and deploy it alongside the [summary task](./tasks). The parent waits for the child result before creating a report file.

```ts
import { AbortTaskRunError, queue, task } from "@flaretask/sdk"
import { summary } from "./report"

export const exportReport = task({
  id: "report.export",
  queue: queue({ name: "report-exports", concurrencyLimit: 1 }),
  async run(input: { rows: number[] }, ctx) {
    const child = await summary.triggerAndWait(input, {
      idempotencyKey: ctx.runId + ":summary",
      maxWaitMs: 90_000,
      signal: ctx.signal,
    })
    if (!child.ok) {
      if (!child.error.retryable) throw new AbortTaskRunError(child.error.message)
      throw new Error(child.error.message)
    }
    const file = await ctx.artifacts.upload(
      "report.json",
      JSON.stringify(child.output),
      { contentType: "application/json" },
    )
    return { summaryRunId: child.id, fileId: file.id }
  },
})
```

`triggerAndWait` returns `{ ok: true, id, runId, output }` or `{ ok: false, id, runId, error }`. The parent can return a partial result or throw an error. Submission failures, lost connections, and wait timeouts throw exceptions. See [waiting for a result](./runs).

The child's idempotency key stays the same when the parent retries. If the child already failed, reusing the key returns that failed run. To execute it again, deliberately choose a fresh business key and account for any repeated side effects.

## Submit without waiting for completion

```ts
import { task, tasks } from "@flaretask/sdk"
import type { summary } from "./report"

export const requestSummary = task({
  id: "report.request",
  async run(input: { rows: number[] }, ctx) {
    const handle = await tasks.trigger<typeof summary>("report.summary", input, {
      idempotencyKey: ctx.runId + ":summary",
    })
    return { summaryRunId: handle.runId }
  },
})
```

The parent waits for submission to be acknowledged, then returns the child ID. A later child failure leaves a successful parent unchanged. Inside a task, `tasks.trigger`, `tasks.triggerAndWait`, and task handles use the current attempt's credentials. The control plane verifies the parent's lease and records `parentRunId`, which you can inspect on the child's run details.

## Reuse a checkpoint

```ts
import { task } from "@flaretask/sdk"

export const reportBounds = task({
  id: "report.bounds",
  async run({ rows }: { rows: number[] }, ctx) {
    const bounds = await ctx.step.run("bounds-v1", async () => {
      if (rows.length === 0) throw new Error("Missing rows")
      return { min: Math.min(...rows), max: Math.max(...rows) }
    })
    const file = await ctx.artifacts.upload("bounds.json", JSON.stringify(bounds))
    return { fileId: file.id, bounds }
  },
})
```

If the upload fails, the next attempt starts at the beginning of `run`. When the executor finds a previously committed inline result for the same step key, it returns that value. A failed step runs again.

- Choose a stable, distinct key for each logical step. Include a business ID when looping. Each key should identify a single result.
- Keep results small and JSON-serializable. Store large files with `ctx.artifacts.upload` and return a reference from the step.
- In an ordinary task, repeating a key within one attempt can execute the callback again. A process can also stop between an external write and the checkpoint commit. Give downstream services a stable idempotency key for writes.

## Plan capacity for triggerAndWait

A parent using `triggerAndWait` keeps its execution slot and queue capacity. A parent and child sharing a queue limited to one concurrent run can deadlock. Even with separate queues, reserve enough slots for the deepest waiting chain. A two-level synchronous call needs at least two slots. With limited capacity, submit asynchronously and process the result in a follow-up task.

With ordinary `trigger` or `triggerAndWait` calls from a regular task, the child resolves its release independently. Keep inputs compatible across release changes. Cancelling a parent or timing out its wait does not automatically cancel an existing child. If you need independent cancellation, call `trigger` first, store the child ID, and call `runs.cancel` from an authorized server.
