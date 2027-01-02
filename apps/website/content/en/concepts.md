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
| **[Workers](https://developers.cloudflare.com/workers/)** | Authenticates API requests, serves `/console` (your Dashboard), handles callbacks, **and runs `runtime: "worker"` / auto-routed I/O tasks directly inside V8 Isolates at $0 I/O wait cost** |
| **[Durable Objects](https://developers.cloudflare.com/durable-objects/)** | SQLite-backed **Scheduler** (queues, concurrency limits, retries, Cron alarms, circuit breakers, workflow waits) plus **Instance / Pool** coordinators |
| **[Containers](https://developers.cloudflare.com/containers/)** | Runs heavy compute, native binary packages (`sharp`, `ffmpeg`), Node `child_process` or `>15m` tasks in isolated Node.js 24 containers in parallel (`--cap 4` by default) with **Adaptive Idle Sleep** |
| **[R2](https://developers.cloudflare.com/r2/)** | Stores code, worker & native dependency bundles, streamed log chunks, uploaded artifacts, and large (`>128 KiB`) inputs or outputs |
| **[Queues](https://developers.cloudflare.com/queues/)** | Streams run state-change events asynchronously from the scheduler outbox to the search index |
| **[D1](https://developers.cloudflare.com/d1/)** | Stores encrypted runtime secrets, releases, runner permissions, dead-letter records and the 30-day searchable run index |

## 3.5 Dual-Engine execution: Workers + Containers automatically

Not every background job needs a full Linux container. Sending an email, calling an LLM API, or running a 1-second Cron spends 99% of its wall-clock time waiting on network I/O—while resizing images with `sharp` or running `child_process` needs a full Node.js container.

When you enable **`runtime: "auto"`** in [`task.config.ts`](./config) (or set `runtime: "worker"` on individual tasks), FlareTask inspects each task file’s dependency graph during build and automatically picks the fastest, cheapest Cloudflare engine per task:

| Engine | Automatically chosen for | Cold start & cost advantage |
| --- | --- | --- |
| **Cloudflare Workers (V8 Isolate)** | Pure I/O tasks (AI APIs, emails, webhooks, DB queries, short Crons) with no native addons or container-only Node built-ins | **~2ms start · $0 I/O wait billing** (private Service Binding, zero containers booted) |
| **Cloudflare Containers (`node24-slim`)** | Tasks using `build.external` / `.node` addons (`sharp`), `child_process`, `worker_threads`, `maxDuration > 15m`, or `standard-*` machines | Full Node.js 24 + native binaries, **`lite` (256 MiB)** tier & **Adaptive Idle Sleep** (sleeps in 10s when idle) |

During rolling deploys or rollbacks, any in-flight run pinned to an older release whose Worker bundle SHA differs transparently falls back to its immutable R2 Container bundle—zero version-skew errors.

*(Need a task to reach an internal VPC database or a local GPU? You can optionally point specific tasks to [self-hosted servers](./runners) while Cloudflare still handles queuing, retries and monitoring—try switching between **Cloudflare** and **Self-hosted** in the [interactive architecture diagram](/#how-it-works).)*

## 4. Life of a cloud run from start to finish

1. **Publish (`npm run deploy`)**: The CLI bundles your TypeScript tasks, verifies exports locally, uploads checksummed archives to R2 and registers a `ready` release manifest.
2. **Accept (`tasks.trigger`)**: The gateway Worker verifies your API key, offloads payloads larger than `128 KiB` to R2, picks a scheduler shard (co-locating matching `concurrencyKey` or `queue` runs) and returns `runId` immediately.
3. **Schedule & dispatch**: The Scheduler Durable Object checks `idempotencyKey` and concurrency limits in SQLite. For **`runtime: "worker"`** tasks, it dispatches directly over a private Cloudflare Service Binding to your companion Worker Executor (`{worker}-exec`) with zero container wakeups. For Container tasks, it coordinates capacity via `ManagedCapacityDO` (`lite` / `basic` / `standard-*`), and signals **Adaptive Idle Sleep** (10s fast sleep when no work is queued or imminent, 60s warm retention under bursts).
4. **Execute & stream**: Inside the container, the Supervisor spawns a fresh Node.js child process with a tier-appropriate V8 memory limit and process-tree cleanup, streams logs to R2 every 2.5 seconds, renews its execution lease via heartbeats, and reports the final JSON output (waking `/wait` listeners instantaneously with zero polling).
5. **Retain, alert & clean up**: Live run state stays hot in the Scheduler Durable Object for **7 days**, remains queryable—including full inline or signed R2 `output`—via the D1 archive index for **30 days**, sends HMAC-SHA256 signed DLQ alert webhooks on terminal failures if configured, and cleans up expired D1/R2 records via indexed throttled GC afterward.

## 5. How paused workflows save compute

When a [`workflow()`](./workflows) hits `await ctx.sleep("24h")` or `await ctx.waitForApproval("publish")`, the Scheduler Durable Object records the wait in SQLite and **immediately releases the container lease**. No container stays awake during those 24 hours. When the timer fires or an approval arrives, the scheduler queues the same `runId` again, and a fresh process replays straight past already-committed `ctx.step(...)` checkpoints to run the next lines of code.

## 6. At-least-once execution & safe side effects

Like every distributed job queue, if a machine loses power *after* charging a credit card but *before* reporting `complete`, the lease expires and the scheduler retries the task. Keep external side effects safe with three habits:
- Pass **`idempotencyKey`** to `tasks.trigger(...)` so duplicate clicks or webhook retries don't create a second run.
- Wrap multi-step side effects in **`ctx.step(...)`** so later steps failing don't re-run earlier steps.
- Pass **`ctx.idempotencyKey`** (or a unique database order ID) to downstream APIs like Stripe or Resend so even a mid-flight retry never double-charges.
