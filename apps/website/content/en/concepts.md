# How FlareTask works

You don’t need to know FlareTask’s internals to deploy and run tasks—`npm run dev` and `npm run deploy` set everything up automatically. Read this page whenever you’re curious about what happens behind the scenes on your laptop and on Cloudflare.

## 1. Three core nouns: Task, Run and Attempt

- **Task** — The TypeScript recipe you write in `workers/` (for example `report.summary`).
- **Run** — One request to execute a task with specific input JSON (identified by a `runId` like `run_s0_...`).
- **Attempt** — One try at executing that run. If Attempt 1 hits a temporary network error, Attempt 2 runs a couple of seconds later under the **exact same `runId`**.

## 2. How `npm run dev` works locally without Docker

When you run `npm run dev` in a starter project, FlareTask uses Cloudflare’s **Miniflare** engine to run the exact same Worker, Durable Objects, D1 database, R2 storage and Queues right inside Node.js on your laptop—and spawns an isolated Node.js child process to execute your task code:

```text
trigger.ts ──▶ Local Worker ──▶ Scheduler DO ──▶ Local Supervisor ──▶ Your task process
                                      ▲                                      │
                                      └───────── live logs & output ─────────┘
```

Because both local dev and Cloudflare use the same scheduling engine, queues, retries, Cron alarms and workflow checkpoints behave identically on your computer and in the cloud.

## 3. Which Cloudflare services run your tasks in the cloud

By default, FlareTask runs **100% on your Cloudflare account** with zero external servers:

| Cloudflare service | What FlareTask uses it for |
| --- | --- |
| **[Workers](https://developers.cloudflare.com/workers/)** | Authenticates API requests, serves `/console` (your Dashboard) and handles runner callbacks |
| **[Durable Objects](https://developers.cloudflare.com/durable-objects/)** | SQLite-backed **Scheduler** (queues, concurrency limits, retries, Cron alarms, workflow waits) plus **Instance / Pool** coordinators |
| **[Containers](https://developers.cloudflare.com/containers/)** | Runs your bundled Node.js 24 tasks in isolated containers in parallel (`--cap 4` by default) |
| **[R2](https://developers.cloudflare.com/r2/)** | Stores code bundles, streamed log chunks, uploaded artifacts, and large (`>128 KiB`) inputs or outputs |
| **[Queues](https://developers.cloudflare.com/queues/)** | Streams run state-change events asynchronously from the scheduler outbox to the search index |
| **[D1](https://developers.cloudflare.com/d1/)** | Stores encrypted runtime secrets, releases, runner permissions, dead-letter records and the 30-day searchable run index |

*(Need a task to reach an internal VPC database or a local GPU? You can optionally point specific tasks to [self-hosted servers](./runners) while Cloudflare still handles queuing, retries and monitoring—try switching between **Cloudflare** and **Self-hosted** in the [interactive architecture diagram](/#how-it-works).)*

## 4. Life of a cloud run from start to finish

1. **Publish (`npm run deploy`)**: The CLI bundles your TypeScript tasks, verifies exports locally, uploads checksummed archives to R2 and registers a `ready` release manifest.
2. **Accept (`tasks.trigger`)**: The gateway Worker verifies your API key, offloads payloads larger than `128 KiB` to R2, picks a scheduler shard (co-locating matching `concurrencyKey` or `queue` runs) and returns `runId` immediately.
3. **Schedule & dispatch**: The Scheduler Durable Object checks `idempotencyKey` and concurrency limits in SQLite, then coordinates capacity via an event-driven waiter queue (`ManagedCapacityDO`) to allocate a warm Cloudflare Container (multiplexing up to **16 concurrent `machine: "io"` tasks** on a single container, or isolating heavy `basic`/`standard-*` tasks 1-per-container).
4. **Execute & stream**: Inside the container, the Supervisor spawns a fresh Node.js child process with a tier-appropriate V8 memory limit and process-tree cleanup, streams logs to R2 every 2.5 seconds, renews its execution lease via heartbeats, and reports the final JSON output (waking `/wait` listeners instantaneously with zero polling).
5. **Retain, alert & clean up**: Live run state stays hot in the Scheduler Durable Object for **7 days**, remains queryable—including full inline or signed R2 `output`—via the D1 archive index for **30 days**, sends HMAC-SHA256 signed DLQ alert webhooks on terminal failures if configured, and cleans up expired D1/R2 records via indexed throttled GC afterward.

## 5. How paused workflows save compute

When a [`workflow()`](./workflows) hits `await ctx.sleep("24h")` or `await ctx.waitForApproval("publish")`, the Scheduler Durable Object records the wait in SQLite and **immediately releases the container lease**. No container stays awake during those 24 hours. When the timer fires or an approval arrives, the scheduler queues the same `runId` again, and a fresh process replays straight past already-committed `ctx.step(...)` checkpoints to run the next lines of code.

## 6. At-least-once execution & safe side effects

Like every distributed job queue, if a machine loses power *after* charging a credit card but *before* reporting `complete`, the lease expires and the scheduler retries the task. Keep external side effects safe with three habits:
- Pass **`idempotencyKey`** to `tasks.trigger(...)` so duplicate clicks or webhook retries don't create a second run.
- Wrap multi-step side effects in **`ctx.step(...)`** so later steps failing don't re-run earlier steps.
- Pass **`ctx.idempotencyKey`** (or a unique database order ID) to downstream APIs like Stripe or Resend so even a mid-flight retry never double-charges.
