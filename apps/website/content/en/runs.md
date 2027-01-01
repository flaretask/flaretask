# Manage runs

A single run can have multiple attempts. Use `runs.retrieve` for current status, `runs.wait` for the final result, and `runs.list` to search across runs.

## Inspect one run

These examples use the [default server client](./trigger). Keep the complete `runId` from `trigger` and pass it to the API unchanged.

```ts
import { runs } from "@flaretask/sdk"

export async function inspect(runId: string) {
  const run = await runs.retrieve(runId)
  if (run.output?.kind === "inline") return run.output.json
  if (run.output?.kind === "r2") return { sizeBytes: run.output.sizeBytes }
  return { status: run.status, attempts: run.attemptCount, code: run.error?.code }
}
```

Details include `taskId`, `releaseId`, `projectId`, `environment`, `pool`, `queueName`, `concurrencyKey`, `parentRunId`, `tags`, `attemptCount`, and `maxAttempts`. The fields `createdAtMs`, `updatedAtMs`, and `scheduledForMs` use millisecond timestamps. `output` holds an inline JSON value or an object storage reference, and is `null` until output is available.

| Status | Meaning |
| --- | --- |
| `waiting_release` | Accepted and waiting for the requested release |
| `scheduled` | Waiting for a future start time |
| `queued` | Waiting for capacity or a concurrency slot |
| `leased` | Assigned to a runner and awaiting acknowledgment |
| `running` | The runner has acknowledged the attempt |
| `waiting` | A workflow is suspended with no active runner lease |
| `retry_wait` | Waiting for another attempt |
| `cancelling` | Cancellation requested and termination pending |
| `succeeded`, `failed`, `cancelled` | The three terminal states |

## Inspect a waiting workflow

Find suspended runs with `runs.list({ status: "waiting" })`, then call `runs.retrieve(runId)` for current details. A [workflow](./workflows) includes `workflow: true`. While waiting, `waitDeadlineMs` is the deadline in Unix milliseconds or `null` for an open-ended wait.

| `waitingFor.kind` | Additional fields |
| --- | --- |
| `sleep` | `key` and the earliest wake time `untilMs` |
| `event` | `key`, `name`, optional `timeoutMs` and `approval: true` for a human decision |
| `child` | `key` and the child `runId`. Inspect that child for its current state |

From a server with `runs:write`, call `runs.sendEvent(runId, name, data, { idempotencyKey, waitKey })` or `client.sendEvent` with the same arguments. Pass the original `waitingFor.key` as `waitKey` to target that exact wait. Omit it to allow [early delivery](./http-runs). A wake keeps the same run ID and `attemptCount`. Calling `runs.replay` explicitly creates a new run with a separate history.

## Wait for a result

`runs.wait` long-polls the same ID. On success the SDK unwraps inline output or fetches JSON from object storage using a signed URL. The generic only affects the TypeScript type.

```ts
import { runs, type TaskOutput } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function readReport(runId: string) {
  const result = await runs.wait<TaskOutput<typeof summary>>(runId, {
    pollTimeoutSec: 10,
    maxWaitMs: 60_000,
    signal: AbortSignal.timeout(65_000),
  })
  if (result.ok) return result.output.mean
  throw new Error(result.error.code + " " + result.error.message)
}
```

- `pollTimeoutSec` controls one poll and defaults to 20 seconds. The SDK clamps it to 1–30 seconds. The current server waits up to 25 seconds per request.
- `maxWaitMs` limits total waiting time. The default is unlimited. The deadline covers polling, response reads and output downloads. For `triggerAndWait` it starts after the server returns the run ID.
- `signal` can interrupt polling. The remote run continues when you stop waiting.

A failed or cancelled run returns `{ ok: false, id, runId, error }`. The error includes `code`, `message`, and `retryable`, with optional `stack` and `exitCode`. Network failures, timeouts, and output download errors throw exceptions. You can still look up the original ID.

## Filter and paginate

`runs.list` uses an asynchronously updated index that can miss intermediate states. A search limited to `scheduled` sorts by scheduled time, earliest first. Other searches sort by creation time, newest first. Use `retrieve` to confirm an individual run's state.

```ts
import { runs } from "@flaretask/sdk"

const filter = { taskId: "report.summary", tag: "report" }
const page = await runs.list({ ...filter, pageSize: 20 })
if (page.nextCursor) {
  const next = await runs.list({ ...filter, pageSize: 20, cursor: page.nextCursor })
  console.log(next.data.map(run => run.id))
}

for await (const run of runs.list({
  ...filter,
  status: ["DELAYED", "QUEUED"],
  pageSize: 25,
  limit: 100,
})) {
  console.log(run.taskIdentifier, run.delayedUntil?.toISOString(), run.tags)
}
```

`status` accepts one status or an array. Supported aliases include `DELAYED`, `QUEUED`, `EXECUTING`, `COMPLETED`, `FAILED`, `CANCELED`, and `CANCELLED`. Results always use lowercase states. `tag` matches one exact tag.

Using `await` returns `{ data, nextCursor }`. For a single page, `pageSize` takes precedence over `limit`. Pages default to 50 entries and allow up to 200. Start a new query with `cursor` to advance. Calling `nextPage()` repeatedly on the same query reuses its first request. The `for await` form advances automatically, with `limit` setting the maximum total. Deduplicate by `id` when processing changing results across pages.

In a list item, `createdAt` and `updatedAt` are `Date` objects. `delayedUntil` is a `Date` or `null`. The list provides `errorCode`. Retrieve the run for full error details and output.

## Cancel and replay

```ts
import { runs } from "@flaretask/sdk"

export async function stop(runId: string) {
  const current = await runs.cancel(runId)
  if (current.status === "cancelling") {
    await runs.wait(runId, { maxWaitMs: 30_000 })
  }
  return (await runs.retrieve(runId)).status
}

export async function replay(runId: string) {
  const next = await runs.replay(runId)
  return next.runId
}
```

Cancelling a finished run returns its existing terminal state. Cancellation cannot recall sent email or undo completed writes.

**Replay creates a new run.** By default it reuses the input, task, release, pool, queue, concurrency key and tags. Use `runs.replay(runId, { releaseMode: "latest" })` to target the current default release. Pass `input` to replace the entire payload, for example `runs.replay(runId, { input: { rows: [4, 8] } })`. Check for prior side effects first.

The equivalent client methods are `client.getRun` or `client.retrieveRun`, `client.waitForRun`, `client.listRuns`, `client.cancelRun`, and `client.replayRun`. Pass a run-scoped read token to `retrieve(runId, { publicAccessToken })`. Cancellation and replay require project credentials.
