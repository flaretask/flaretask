# Concurrency, delays & idempotency

FlareTask gives you three simple tools to keep background work orderly under load:
1. **Shared queues (`queue`)** — Protect a rate-limited external API or database by capping how many runs execute at the same time.
2. **Per-customer limits (`concurrency`)** — Keep one heavy user who submits 200 jobs from starving every other user.
3. **One-time delays (`delay` / `runAt`) & deduplication (`idempotencyKey`)** — Schedule a follow-up for tomorrow and prevent double-charges when someone clicks twice.

## 1. Limit parallel runs (shared queue + per-customer key)

Suppose your AI indexing task calls an API that allows 4 concurrent requests overall, and you also want each workspace’s batches processed one at a time in order:

```ts
import { queue, task } from "@flaretask/sdk"

type IndexInput = { workspaceId: string; documentIds: string[] }

// Reuse this queue object across multiple tasks if they share the same external API
export const aiQueue = queue({ name: "ai-indexing", concurrencyLimit: 4 })

export const indexBatch = task({
  id: "index.batch",
  queue: aiQueue,
  concurrency: {
    key: (input: IndexInput) => `workspace:${input.workspaceId}`,
    limit: 1,
  },
  async run(input: IndexInput) {
    return { indexedCount: new Set(input.documentIds).size }
  },
})
```

### How to pass the customer concurrency key when triggering

- **Calling `indexBatch.trigger(input)` directly**: The SDK runs your `concurrency.key(input)` function automatically and attaches `concurrencyKey` for you!
- **Calling `tasks.trigger("index.batch", input, ...)` by string ID** (for example from a separate Next.js repo that doesn’t import the worker module): Pass `concurrencyKey` explicitly in options:

```ts
import { tasks } from "@flaretask/sdk"

await tasks.trigger(
  "index.batch",
  { workspaceId: "ws_42", documentIds: ["doc_1", "doc_2"] },
  {
    concurrencyKey: "workspace:ws_42",
    idempotencyKey: "index:ws_42:batch_99",
  },
)
```

> [!TIP] Waiting jobs don’t waste retry attempts or hold slots
> Extra jobs stay safely in `queued` until a slot opens. Even better: runs waiting for a retry backoff (`retry_wait`) and [workflows](./workflows) paused at `ctx.sleep` or `ctx.waitForApproval` automatically **release** both their queue and customer concurrency slots so other work keeps moving!

## 2. Schedule a one-time delay (`delay` or `runAt`)

Want to send an onboarding check-in email 24 hours after signup, or expire an unpaid cart in 30 minutes? Pass `delay` or `runAt` when triggering any task:

```ts
import { tasks } from "@flaretask/sdk"

// Run 24 hours from now
await tasks.trigger("email.followup", { userId: "u_123" }, {
  delay: "24h",
  tags: ["onboarding"],
})

// Or run at a specific Date / UTC timestamp
const launchDate = new Date("2027-02-01T09:00:00Z")
await tasks.trigger("campaign.announce", { campaignId: "feb-launch" }, {
  runAt: launchDate,
})
```

- `delay` accepts `"500ms"`, `"30s"`, `"15m"`, `"24h"`, `"7d"`, `"1w"`, compound strings like `"1h30m"`, or seconds.
- Need to cancel a delayed job before it fires (for example, the user already completed checkout)? Save the returned `runId` and call [`await runs.cancel(runId)`](./runs)!
- Need a job that repeats every day or every hour? Use [`schedules.task` (Cron)](./schedules) instead.

## 3. Prevent duplicate runs (`idempotencyKey`)

Users double-click buttons, mobile networks retry POST requests, and webhook providers (like Stripe or GitHub) often deliver the same event more than once. Pass a stable `idempotencyKey` tied to the business event so FlareTask only creates one run:

```ts
const handle = await tasks.trigger(
  "invoice.generate",
  { orderId: "ord_881" },
  {
    idempotencyKey: "invoice:ord_881",
    idempotencyKeyTTL: "7d",
  },
)

if (handle.deduplicated) {
  console.log("Already triggered earlier, reusing run:", handle.runId)
}
```

| What happens when you pass `idempotencyKey` | Platform response |
| --- | --- |
| No key provided | Every call creates a brand-new run |
| Same key + **same task & JSON input** (within TTL) | Returns the existing `runId` with `deduplicated: true` |
| Same key + **different task or changed JSON input** | Throws `409 IDEMPOTENCY_CONFLICT` so accidental bugs don't silently reuse stale results |
| Key TTL expired (default `7d`, max `365d`) | Starts a new run |

> [!DETAILS] Advanced: multi-shard concurrency & database uniqueness
> - **Single-shard default vs multi-shard scaling**: Guided Cloudflare deployments use a single scheduler shard, where queue and `concurrencyKey` limits are exact across your environment. If you configure multiple scheduler shards for high-throughput custom deployments, FlareTask automatically co-locates runs sharing a `concurrencyKey` or `queue` onto the same shard; avoid using queue concurrency alone as a strict distributed mutex across unrelated keys.
> - **Protect external side effects too**: `idempotencyKey` deduplicates *submissions*, while an automatic retry after a mid-flight network drop re-executes `run()`. For sensitive writes (like charging a card or inserting an order row), also pass `ctx.idempotencyKey` or a unique order ID to Stripe / your database!
