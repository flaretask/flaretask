# Troubleshooting runs

Start with the `runId` and use the run detail to locate the problem in release selection, queuing, execution or result delivery. Check for prior side effects before retrying or replaying work.

## Node.js version or undici startup error

Run `node -v` in the terminal where you start FlareTask. Use **Node.js 24** (minimum 22.19.0). On Node 20, the 0.2.0 starter can fail in `undici` at `createZstdDecompress.bind` before the Dashboard opens.

Keep your existing project. If you use nvm, run these commands in the project directory.

```sh
nvm install 24
nvm use 24
node -v
npm run dev
```

For a single session with dependencies already installed, run `npx node@24 packages/local/dist/index.mjs dev`. This leaves your default Node.js version unchanged.

## Check the starter first

If the version check stopped `npm create` before creating a project, switch to Node.js 24 and retry the [quickstart](./quickstart). If the destination exists, choose a new directory for a new project. If dependency installation failed, fix npm connectivity and run `npm install` inside the project. A ZIP download also requires this install step.

Run `npm run demo` from the project folder. This command exits after printing the result. For a persistent Dashboard, start `npm run dev` or `npm run tour` and use the link printed by this session. Stop other sessions in this folder before starting again. To archive local history, stop the launcher and run `npm run reset`.

## Fetch details, logs and artifacts

On the server, set `TASK_PLATFORM_API_URL`, `TASK_PLATFORM_API_KEY` and `RUN_ID`. Use credentials from the same project environment as the run.

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/runs/$RUN_ID"
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/runs/$RUN_ID/logs"
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/runs/$RUN_ID/artifacts"
```

The detail endpoint reads scheduler state. Lists and dead letters use asynchronous indexes and can briefly lag behind. Managed and self-hosted runners upload at most 500 buffered log entries at the end of an attempt. The log endpoint reads up to 50 R2 chunks per request. Check the local terminal for development output. Refresh the artifact list to obtain new download URLs when links expire.

## Locate the issue by state

| State | What to check |
| --- | --- |
| `waiting_release` | Check the selected release. An expired wait window produces `RELEASE_WAIT_TIMEOUT` |
| `scheduled` | Check the scheduled timestamp and client time zone. The SDK filter `DELAYED` maps to this state |
| `queued` | Verify that a runner is connected to the right pool with a free slot. Check the queue and concurrency key limits |
| `leased` | The scheduler is waiting for acknowledgement. The window is 45 seconds for managed execution and 20 seconds for self-hosted and development runners |
| Long-running `running` | Check external request timeouts, heartbeats and parent-child dependencies. A parent using `triggerAndWait` holds a slot. Check child capacity |
| `waiting` | Inspect `waitingFor.kind` and `waitDeadlineMs`. A workflow releases capacity until a timer, event or child wakes it |
| `retry_wait` | The last attempt failed and the scheduler is waiting for the backoff interval |
| `failed` | Inspect `error.code`, `error.message`, `attemptCount` and the release's `retry` policy |

## A workflow did not resume

Check [run details](./runs) before resending anything. For an event, compare the name and original `waitKey` with `waitingFor`. An [event response](./http-runs) with `accepted: false` can indicate an expired or replaced wait. If a delivery was accepted early, it can remain buffered until the workflow reaches a matching wait. An approval expects `true` or `false`. Reuse the exact payload and idempotency key on a transport retry.

| Code | Action |
| --- | --- |
| `WORKFLOW_UNSUPPORTED` | Upgrade the SDK, CLI, control plane and runners together. Rebuild and check that the release marks this task `workflow: true` |
| `WORKFLOW_BLOCKING_WAIT` | Replace an in-workflow `triggerAndWait` with `await ctx.run(child, input)` |
| `WORKFLOW_REPLAY_ERROR` | Check for duplicate step names, missing `await`, overlapping operations or nondeterministic branches. Check for edits to local dev source during a wait |
| `WORKFLOW_EVENT_TIMEOUT` | Verify the delivery time and handle `WorkflowEventTimeoutError` inside the workflow if expiry is expected |
| `WORKFLOW_CHILD_FAILED` | Inspect the child's run and retry policy. Catch `WorkflowChildError` for a fallback |

## Requests rejected or execution interrupted

| Code | Action |
| --- | --- |
| `401` or `403` | Check the key's environment, read token scope and runner credentials. For `POOL_NOT_AUTHORIZED` also check pool type and allowed projects |
| `404 RELEASE_NOT_FOUND` or `TASK_NOT_IN_RELEASE` | Check the default release, pinned release and task ID. Republish if needed |
| `409 IDEMPOTENCY_CONFLICT` | The key belongs to another task or payload. Compare the business event and serialized input before considering a new key |
| `409 RUNNER_ALREADY_CONNECTED` | An identically named runner is online in this pool. Stop the duplicate process or register a separate ID per machine |
| `410 RELEASE_DEPRECATED` | The specified release has stopped accepting new runs. Select a `ready` release |
| `ACK_TIMEOUT` or `LEASE_EXPIRED` | Check cold starts, WebSocket disconnects, HTTP callbacks and heartbeats. Late results from expired leases are rejected |
| `SUPERVISOR_BOOTSTRAP_ERROR` or `AGENT_EXECUTION_ERROR` | Check signed downloads, R2 archives, digests, native dependency architecture and cache permissions |
| `SCHEMA_VALIDATION_ERROR` | Correct the input at the source and trigger again. Schema failures are not automatically retried |

## Control retries

The default policy permits three attempts including the first. Exponential backoff starts at two seconds, doubles each time and caps the base interval at 120 seconds, with additional random jitter. Set `retry` on the task definition for fixed intervals.

```ts
import { task } from "@flaretask/sdk"

export const refresh = task({
  id: "cache.refresh",
  retry: {
    maxAttempts: 3,
    backoff: "fixed",
    initialDelayMs: 5000,
    randomize: false,
  },
  async run(input: { key: string }) {
    return { key: input.key }
  },
})
```

Throwing `AbortTaskRunError` or returning `{ skipRetrying: true }` from `catchError` stops further attempts. Protect external writes with business-level idempotency, especially when a request may have reached its destination before the runner lost the response.

## Recover dead letters

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/dlq"
```

The endpoint returns the 100 most recent dead letters for the current project environment. Check whether the original release is available and whether business data has already been written before choosing a recovery path.

**Replay creates a new run with the original input and release by default.** It also carries over the original pool, queue, concurrency key and tags. Confirm it is safe to repeat external effects before continuing.

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/runs/$RUN_ID/replay"
```

Use `runs.replay(runId, { releaseMode: "latest" })` for a fix in the current default release, or provide a replacement `input` to correct the payload. If stored input is unavailable, verify the original data in your own system before supplying a replacement. Keep both run IDs. See [replay errors and request options](./http-runs).

## Common limits

| Parameter | Range or behavior |
| --- | --- |
| Attempt timeout | 1 to 604800 seconds, default 300 seconds |
| Lease | 15 to 600 seconds, default 60 seconds. Runners must renew active leases |
| `maxAttempts` | 1 to 20 attempts |
| Input | JSON larger than 128 KiB is stored in R2. Check that the runner can fetch the signed URL |
| Tags | Up to 16 per run, 1 to 64 characters each |
| Idempotency key | 1 to 256 characters with a default lifetime of seven days |

For build or connection issues, see [Project configuration](./config) and [Runners](./runners).
