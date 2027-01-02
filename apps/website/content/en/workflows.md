# Workflows & human approvals

An ordinary `task()` runs from start to finish in one go. When a multi-step process needs to **sleep for hours or days**, **wait for a webhook**, **pause for a human approval**, or **wait on child tasks**, use **`workflow()`** instead.

Whenever a workflow reaches a wait, FlareTask saves its progress in Cloudflare Durable Objects and **completely frees the container slot**—so waiting 24 hours for a human reviewer uses zero container CPU or memory! It works locally, on Cloudflare Containers and on self-hosted servers with no extra bindings to configure.

## 1. Write a workflow with child tasks & approval

Create `workers/publish.ts` next to `workers/report.ts`. This workflow runs `report.summary` as a child task, gives a human reviewer 24 hours to approve or reject in the Dashboard, and saves the final JSON artifact only when approved:

```ts
import { workflow, WorkflowEventTimeoutError } from "@flaretask/sdk"
import { summary } from "./report"

export const publishReport = workflow({
  id: "report.publish",
  async run(input: { rows: number[] }, ctx) {
    // 1. Run child task and automatically release this workflow's slot while waiting
    const report = await ctx.run(summary, input)

    // 2. Pause up to 24 hours for a human click (Approve = true, Reject = false)
    try {
      const approved = await ctx.waitForApproval("publish", { timeout: "24h" })
      if (!approved) return { published: false, reason: "rejected" }
    } catch (error) {
      if (error instanceof WorkflowEventTimeoutError) {
        return { published: false, reason: "expired" }
      }
      throw error
    }

    // 3. Wrap side effects in ctx.step() so finished work is never repeated on replay
    const fileId = await ctx.step("save-report", async () => {
      const file = await ctx.artifacts.upload(
        "report.json",
        JSON.stringify(report),
        { contentType: "application/json" },
      )
      return file.id
    })

    return { published: true, fileId }
  },
})
```

### Try approving it in the Dashboard

1. Deploy (`npm run deploy`) or run locally (`npm run dev`), and trigger `report.publish` with `{ "rows": [2, 3] }`.
2. Open the run in the [Dashboard](./dashboard)—as soon as the child task finishes, the workflow enters **`waiting`** and displays **Approve** and **Reject** buttons!
3. Click **Approve** and watch the workflow wake up and upload `report.json`.

## 2. All workflow operations (`ctx`)

| Operation | What happens |
| --- | --- |
| `await ctx.step("charge-card", fn)` | Executes `fn` once, checkpoints the returned JSON, and reuses that saved result on every future wake (`ctx.step.run` is an alias) |
| `await ctx.sleep("30m")` | Suspends the workflow for a duration (`"30s"`, `"2h"`, `"3d"`, or seconds) and frees the container |
| `await ctx.sleepUntil(date)` | Suspends until a specific `Date` |
| `await ctx.waitForEvent<T>("paid", { timeout: "2d" })` | Suspends until your backend calls `runs.sendEvent(runId, "paid", payload)` |
| `await ctx.waitForApproval("publish", { timeout: "24h" })` | Suspends for a boolean decision (`true` / `false`) from the Dashboard or `runs.sendEvent` |
| `await ctx.run(childTask, input)` | Triggers a child task in the same release, frees the parent’s slot while waiting, and returns the child’s typed output (throws `WorkflowChildError` if the child fails) |
| `return ctx.continueAsNew(nextInput, { delay? })` | Finishes the current run cleanly and atomically spawns a fresh continuation run with `nextInput` (and optional `delay`), keeping replay state tiny for multi-hour batch loops |

### Multi-hour batch loops without a VPS (`ctx.continueAsNew`)

Instead of looping over 10,000 database rows inside one fragile 20-hour container run, process one small page per run and hand off the cursor with **`ctx.continueAsNew()`**:

```ts
import { workflow } from "@flaretask/sdk"

export const syncCatalog = workflow({
  id: "catalog.sync-all",
  async run(input: { cursor: string | null; processed: number }, ctx) {
    const page = await ctx.step("fetch-page", () => fetchNextBatch(input.cursor, 100))
    if (page.items.length === 0) {
      return { done: true, total: input.processed }
    }
    await ctx.step("process-page", () => syncItems(page.items))

    // Cleanly ends this run and chains the next 100 items with fresh state
    return ctx.continueAsNew(
      { cursor: page.nextCursor, processed: input.processed + page.items.length },
      { delay: "5s" },
    )
  },
})
```

Each segment finishes in seconds or minutes (running on Cloudflare Workers or Containers) with zero replay bloat and automatic idempotency (`continue:<runId>`).

## 3. Send approvals or webhook events from your own app

Want to build your own approval button in React or wake a workflow from a Stripe webhook? Use `runs.sendEvent` on your server:

```ts
import { runs, tasks } from "@flaretask/sdk"
import type { publishReport } from "./workers/publish"

// 1. Start the workflow
export async function startPublishFlow(rows: number[]) {
  const handle = await tasks.trigger<typeof publishReport>("report.publish", { rows })
  return handle.runId
}

// 2. Wake a workflow from a webhook (e.g. Stripe invoice.paid)
export async function onInvoicePaidWebhook(runId: string, webhookId: string, invoiceId: string) {
  return runs.sendEvent(runId, "paid", { invoiceId }, {
    idempotencyKey: webhookId,
  })
}

// 3. Submit a human approval decision from your own admin UI
export async function submitApprovalDecision(runId: string, reviewId: string, approved: boolean) {
  const run = await runs.retrieve(runId)
  if (run.waitingFor?.kind !== "event" || !run.waitingFor.approval) {
    throw new Error("Run is not waiting for approval")
  }
  return runs.sendEvent(runId, "publish", approved, {
    idempotencyKey: reviewId,
    waitKey: run.waitingFor.key,
  })
}
```

## 4. Three simple rules for replay-safe workflows

When a paused workflow wakes up hours later, FlareTask runs your `run(input, ctx)` function again from the top in a fresh process, **instantly returning the saved results** of already-finished `ctx.step(...)` and wait calls until it reaches the next new line of code. Keep three rules in mind:

1. **Wrap external API calls, emails, database writes, `Date.now()` and `Math.random()` inside `ctx.step("unique-name", ...)`** so they execute once and replay the exact same value after a wake.
2. **`await` one workflow operation at a time in a deterministic order.** Don’t put `ctx.sleep` / `ctx.waitForEvent` inside a `ctx.step`, and don’t run multiple workflow waits concurrently in `Promise.all` (doing so throws `WORKFLOW_REPLAY_ERROR`).
3. **Give every step a unique name.** Inside a `for` loop, include the item ID in the step name: `await ctx.step("email:" + user.id, () => sendEmail(user))`.

## 5. Calling child tasks from an ordinary `task()` (`triggerAndWait`)

What if you aren’t using `workflow()`, and just want a regular `task()` to trigger a child task?
- **Fire-and-forget (recommended)**: Call `await tasks.trigger("report.summary", input)` inside `run()`—the parent submits the child and finishes immediately without holding a slot.
- **Wait synchronously (`triggerAndWait`)**: In an ordinary `task()` (never inside `workflow()`, where `ctx.run` is better), you can call `await summary.triggerAndWait(input, { maxWaitMs: 90_000, signal: ctx.signal })`:

```ts
import { AbortTaskRunError, task } from "@flaretask/sdk"
import { summary } from "./report"

export const exportReport = task({
  id: "report.export",
  async run(input: { rows: number[] }, ctx) {
    const child = await summary.triggerAndWait(input, {
      idempotencyKey: `${ctx.runId}:summary`,
      maxWaitMs: 90_000,
      signal: ctx.signal,
    })
    if (!child.ok) {
      if (!child.error.retryable) throw new AbortTaskRunError(child.error.message)
      throw new Error(child.error.message)
    }
    return { mean: child.output.mean, childRunId: child.runId }
  },
})
```

> [!WARNING] Avoid single-slot deadlocks with `triggerAndWait`
> Unlike `workflow()`’s `ctx.run`, `triggerAndWait` keeps the parent container process alive while waiting. Guided deployments default to 4 parallel slots (`--cap 4`), so 2-level waits work out of the box—just never put a parent and its `triggerAndWait` child into the same `concurrencyLimit: 1` queue, or the parent will hold the only slot the child needs!
