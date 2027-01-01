# Core concepts

A task defines what to do. A run records a request to do it, and each attempt represents one execution of that request.

## Run the same task locally

The [starter](./quickstart) runs the gateway Worker, Durable Objects, D1, R2 and Queues on your computer using Miniflare. The local Supervisor loads your published task bundle in a Node.js child process. It needs neither Docker nor a cloud account. The Dashboard reads the local control plane. The hosted version can start a Cloudflare Container for that same task instead.

```text
trigger.ts → Worker → Scheduler → Supervisor → task process
                          ↑                        │
                          └──── result or error ───┘
```

Use `npm run dev` to follow your own changes or `npm run tour` to see what happens when a task fails or waits for approval. These sessions store local history under `.flaretask/local/`. One-shot sessions use temporary storage.

## Where Cloudflare fits

FlareTask can run entirely on Cloudflare. You can also [connect your own servers](./runners) when a task needs access to a private network or specific hardware.

| Cloudflare service | What FlareTask uses it for |
| --- | --- |
| [Workers](https://developers.cloudflare.com/workers/) | Receive API requests, check credentials and handle execution callbacks |
| [Durable Objects](https://developers.cloudflare.com/durable-objects/) | Store run state and checkpoints, manage the task queue, schedule retries and dispatch work |
| [Containers](https://developers.cloudflare.com/containers/) | Execute published tasks in the managed pool |
| [R2](https://developers.cloudflare.com/r2/) | Store code, dependencies, large inputs, logs and artifacts |
| [Queues](https://developers.cloudflare.com/queues/) | Deliver run status events to the Worker that updates the search index |
| [D1](https://developers.cloudflare.com/d1/) | Store project and release metadata, searchable run records and dead letters |

The task queue shown in the diagram belongs to the scheduler Durable Object. Cloudflare Queues carries status events after a run changes state.

In the [interactive diagram](/#how-it-works), select **Self-hosted** to see which parts of FlareTask stay on Cloudflare. The cloud boundary narrows around the scheduler and queue. When you publish tasks, FlareTask stores the code and dependencies in R2. With managed execution, Cloudflare also runs the code in Containers. With self-hosted execution, an agent downloads the published code and runs it on your servers. Cloudflare still tracks the run, handles retries and dispatches queued work.

In the demo, your app keeps submitting four independent types of work as you switch modes. Your app can be a website backend, an API or a Cloudflare Worker. It only submits requests and does not need to run a task agent. In self-hosted mode, reduce the server count to zero and watch tasks queue up on Cloudflare. The simulation pauses new requests at 12 waiting runs. Adding a server lets work resume. Actual concurrency depends on [queue limits](./queues) and available capacity.

## Follow a run

Imagine a user requests a summary of two numbers. Your server submits `report.summary` with `{ rows: [2, 3] }` and receives a `runId`. It can return the ID to an authorized user while FlareTask processes the report.

| Stage | What happens |
| --- | --- |
| Publish | The CLI builds a release manifest and uploads code and dependency archives to R2. The manifest identifies tasks, schedules, execution settings and bundle digests |
| Accept | The gateway Worker authenticates the project and environment, resolves the release and selects a scheduler shard using the idempotency key. Inputs over 128 KiB go to R2 |
| Schedule | A Scheduler Durable Object records the run in SQLite, checks idempotency, waits for any start time and enforces concurrency within its shard |
| Dispatch | For managed work, an Instance Durable Object starts or reuses a container. For a connected runner, a Pool Durable Object matches work to capacity over WebSocket |
| Execute | The runner acknowledges a lease, runs the task and renews the lease while active. It reports the result under the same attempt and lease IDs |
| Read | Run detail comes from the scheduler. Events flow through an outbox and Cloudflare Queues to a D1 index for searches and dead letters. R2 stores logs, artifacts and large payloads |

A **release** identifies a published snapshot. A **pool** selects where the work runs. A **queue** limits how many runs can occupy capacity at once. Multiple scheduler shards maintain separate concurrency counts. See [queues and concurrency](./queues).

Managed capacity is shared across the container application. If all instances are busy, eligible runs stay queued without spending an attempt. Under pressure the scheduler can reclaim an idle container for another environment. An active task keeps its slot. A cold start still takes time.

## Pause and resume a workflow

A [workflow](./workflows) is a task with durable waits. At a wait, the scheduler stores the pending timer, event or child ID in Durable Object SQLite, ends the execution lease and releases capacity. A timer alarm, a matching event or a finished child queues the same run again. The runner replays the workflow from the beginning using committed steps and completed waits. FlareTask handles this on its existing scheduler, with no Cloudflare Workflows binding to configure.

## Read the state

Most runs move from `queued` to `leased`, then `running` and `succeeded`. A run can also wait for a release or a scheduled start, retry after a failed attempt, or finish without a result.

| State | Meaning |
| --- | --- |
| `waiting_release` | The requested release is still being prepared |
| `scheduled` | The earliest execution time is in the future |
| `queued` | The run is eligible and needs capacity |
| `leased` | One runner holds the lease and must acknowledge it |
| `running` | The runner has acknowledged the attempt |
| `waiting` | A workflow is suspended. Its timer, event or child can wake it without consuming a retry |
| `retry_wait` | A retryable failure or expired lease triggered a backoff interval |
| `cancelling` | A stop has been requested for an active attempt |
| `succeeded`, `failed`, `cancelled` | Terminal states. Starting over creates a new run |

Use [run detail](./runs) when you need current state. The list view can lag or skip intermediate states because it reads an index.

## What survives a failure

Suppose attempt 1 finishes an external write and the machine disconnects before reporting success. Once its lease expires, the scheduler can start attempt 2 if the retry budget allows it. Both attempts belong to the same run and the same published release, even after the environment default changes. A late result from the old lease cannot replace the current result.

**External effects can happen more than once.** The scheduler cannot tell whether the external write succeeded. Use a stable business key at the destination, such as an order ID protected by a unique constraint. Keep this separate from three FlareTask mechanisms.

- A [trigger idempotency key](./queues) deduplicates matching submissions during a bounded window. Reusing it with a different task or serialized input can cause a conflict.
- A [step checkpoint](./workflows) can reuse a recorded result on another attempt of this run. A crash after the write but before the checkpoint still leaves a gap.
- Cancellation requests a stop. It cannot undo a committed transaction or withdraw a delivered message.

## Decide where to execute

Managed and self-hosted runners load published bundles. A development runner loads local source each time, so editing files can change a later attempt. For consistent version testing, publish the bundle and use a managed or self-hosted pool. See [runners](./runners) and [deployments](./deployment).
