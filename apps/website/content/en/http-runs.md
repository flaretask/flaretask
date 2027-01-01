# Runs, logs and artifacts

A trigger creates a run. Retries create new attempts under the same `runId`, and a workflow resumes under that same ID. Calling the replay endpoint creates a new run.

## POST /v1/runs

Send JSON with a [project key](./http). The examples assume a deployed `report.build` task and reuse the `api`, `auth` and `run_id` shell variables.

```bash
api="$TASK_PLATFORM_API_URL/v1"
auth="Authorization: Bearer $TASK_PLATFORM_API_KEY"
result=$(curl -fsS "$api/runs" -H "$auth" -H "Content-Type: application/json" -d '{
  "taskId": "report.build",
  "input": {"period":"2026-10"},
  "idempotencyKey": "monthly:2026-10",
  "idempotencyKeyTtlSec": 3600,
  "delay": "5m",
  "tags": ["monthly"]
}')
run_id=$(jq -er '.runId' <<<"$result")
```

```json
{
  "runId": "run_s0_0abcd1234efgh5678ij",
  "status": "scheduled",
  "releaseId": "rel_example",
  "deduplicated": false
}
```

Both new and deduplicated requests return `202`. Save the `runId`. A pending release can yield `waiting_release`, a future start yields `scheduled`, and work eligible for dispatch yields `queued`. Duplicate requests return the existing run's current status.

| Request field | Meaning and limits |
| --- | --- |
| `taskId` | Required task ID from the release manifest, 1–128 characters |
| `input` | JSON value for the task. Send `null` for no input. Serialized inputs over 128 KiB are offloaded to object storage and retrieved by the runner |
| `idempotencyKey` | Optional, 1–256 characters. Omit to generate a new key each time |
| `idempotencyKeyTtlSec` | Integer from 1 to 31,536,000. Defaults to 604,800 seconds. The SDK option is `idempotencyKeyTTL` |
| `delay` | Nonnegative seconds, a duration such as `500ms` or `1h30m`, or an ISO date-time |
| `runAt`, `delaySec` | UTC ISO date-time or integer seconds from 0 to 31,536,000. Precedence is `delay`, `runAt`, then `delaySec`. Past times are eligible immediately |
| `tags` | Up to 16 tags of 1–64 characters each |
| `concurrencyKey` | 1–256 characters. Uses the task's configured limit. HTTP clients must compute and pass a value such as `account:42` |
| `queueOverride` | 1–128 characters. Known queues inherit their manifest limit. An unknown name has no queue limit |
| `poolOverride` | Overrides the configured pool. Self-hosted and dev pools must allow this project. Production runs cannot target dev pools |
| `preferredReleaseId`, `taskContentHash` | Select a specific release or look up a content hash |
| `releaseMode`, `releaseWaitTimeoutSec` | Defaults to `strict-with-grace` and 120 seconds. Specify an integer from 5 to 600 |
| `parentRunId` | Optional parent ID. Use [child orchestration](./protocol) from a running task |
| `issuePublicReadToken` | Pass `{}` or `{"ttlSec":600}` to receive `publicAccessToken` in the response |

Within a project environment, the key lifetime starts at creation. Reusing the key with the same task ID and input returns the original record. Changes to tags, timing or queues do not update it. The input digest uses serialized JSON, so preserve object key order. Changing the task ID or input returns `409 IDEMPOTENCY_CONFLICT` with `existingRunId`. External writes still need to tolerate repeated execution.

## Release selection

`latest` uses the environment default. Other modes check `preferredReleaseId` first. An explicit missing ID returns `404`. Without an ID, the most recent `taskContentHash` match takes precedence over the default. The release must already be registered and include the requested task.

- `strict` returns `409 RELEASE_NOT_READY` for a release that is not ready.
- `strict-with-grace` and `latest` can wait for a pending build. The run fails if the wait expires. A failed build returns `422 RELEASE_BUILD_FAILED`.
- A missing release or task returns `404 RELEASE_NOT_FOUND` or `TASK_NOT_IN_RELEASE`. Retired releases return `410 RELEASE_DEPRECATED`. An unauthorized pool returns `403 POOL_NOT_AUTHORIZED`.

## Retrieve a run or wait for a result

`GET /v1/runs/{runId}` and `GET /v1/runs/{runId}/wait` return the same detail object. Wait blocks for up to `timeoutSec` seconds, default 20, range 1–25. A timeout still returns `200` and the current status. Continue waiting only for nonterminal runs. Both endpoints accept a read token for this run.

```bash
curl -fsS -H "$auth" "$api/runs/$run_id"
curl -fsS -H "$auth" "$api/runs/$run_id/wait?timeoutSec=15"
```

| Field | Meaning |
| --- | --- |
| `runId`, `projectId`, `environment`, `taskId`, `releaseId` | Run identity, task and execution version |
| `status`, `attemptCount`, `maxAttempts` | Current state, logical attempts so far and attempt limit |
| `workflow`, `waitingFor`, `waitDeadlineMs` | Workflows include `workflow: true`. While suspended, see the [wait kind and key](./runs) and its Unix deadline in milliseconds or `null` |
| `pool`, `queueName`, `concurrencyKey`, `tags`, `parentRunId` | Routing and parent relationship. The queue, concurrency key and parent ID can be `null` |
| `createdAtMs`, `updatedAtMs`, `scheduledForMs` | Unix milliseconds. Unscheduled runs may have `null` for `scheduledForMs` |
| `output` | `null`, `{"kind":"inline","json":{"rows":3},"sizeBytes":10}` or an `r2` reference with `r2Key`, `sha256`, `sizeBytes` and optional `presignedGetUrl` |
| `error` | `null` or an object with `code`, `message`, `retryable` and optional `stack`, `exitCode` |

Nonterminal states are `waiting_release`, `scheduled`, `queued`, `leased`, `running`, `waiting`, `retry_wait` and `cancelling`. The terminal states are `succeeded`, `failed` and `cancelled`.

## GET /v1/runs/{runId}/input

Returns the complete, unmasked original input. Use a project key with `runs:input:read` or `*`. A public run token or `runs:read` alone receives `403`. Ordinary run details never include this input. Request it only after an explicit user action and keep it out of logs, caches and browser storage.

```json
{ "runId": "run_s0_0123456789ab", "input": { "rows": [2, 3] } }
```

The response uses `Cache-Control: private, no-store`. A missing run or one outside the authorized environment returns `404`. The same verification as replay applies to inline and R2 input. Invalid data returns `409`, a missing object returns `410` and temporary read failures return `503`.

## POST /v1/runs/{runId}/events

Send an event to a [workflow](./workflows) with a project key scoped to `runs:write`. The lookup in this example also needs `runs:read`. A public run read token cannot send events. Verify the caller's permission to act on this run before sending. Set `PUBLISH_RUN_ID` to a `report.publish` run waiting for approval and reuse `api` and `auth` from above.

```bash
run_id="$PUBLISH_RUN_ID"
wait_key=$(curl -fsS -H "$auth" "$api/runs/$run_id" | jq -er '
  .waitingFor | select(.kind == "event" and .name == "publish" and .approval) | .key
') || exit 1
body=$(jq -nc --arg key "$wait_key" '
  {name:"publish", data:true, idempotencyKey:"review-782", waitKey:$key}
')
curl -fsS "$api/runs/$run_id/events" -H "$auth" -H "Content-Type: application/json" -d "$body"
```

```json
{"accepted":true,"deduplicated":false,"status":"queued"}
```

| JSON field | Contract |
| --- | --- |
| `name` | Required, 1–128 characters matching `^[a-zA-Z0-9._:-]{1,128}$` |
| `data` | Required JSON value, up to 128 KiB of serialized UTF-8. Send `null` for an empty event. An approval requires a JSON boolean |
| `idempotencyKey` | Required string, 1–256 characters, unique per logical delivery within this run |
| `waitKey` | Optional string, 1–128 characters. Copy `waitingFor.key` from the intended wait. Keep it with the decision across retries |

A matching event queues a resume. Without `waitKey`, early events are stored for later waits with the same name, oldest matching event first. The response reflects the current run status, which can still be `waiting` for a different event. With `waitKey`, both the name and current wait key must match. Use this option for decisions and time-sensitive signals.

- `200` with `accepted: true` records an event. An identical retry returns `accepted: true, deduplicated: true` even if the workflow has since finished. Retry the saved request body unchanged.
- `200` with `accepted: false, deduplicated: false` ignores a fresh delivery to a stale wait, an expired pending wait, a cancelling run or a terminal run. Refresh run details. A recorded late delivery can return `accepted: false, deduplicated: true` on retry.
- `409 IDEMPOTENCY_CONFLICT` means a recorded key was reused with a changed name, serialized data or wait key. Preserve JSON property order. `409 NOT_A_WORKFLOW` means the target is an ordinary task.
- `400 INVALID_WORKFLOW_EVENT` indicates an invalid request. `400 APPROVAL_REQUIRES_BOOLEAN` indicates a non-boolean value for a pending approval. Oversized data returns `413 EVENT_TOO_LARGE`.

## GET /v1/runs

Use a project key to query the asynchronous index. The `taskId` and `tag` filters are exact matches. Pass comma-separated statuses in `status`. The `limit` defaults to 50 and ranges from 1 to 200. Keep filters unchanged and URL-encode `nextCursor` as `cursor` until the server returns `null`.

```bash
curl -fsSG -H "$auth" "$api/runs" \
  --data-urlencode "status=DELAYED" --data-urlencode "tag=monthly" \
  --data-urlencode "taskId=report.build" --data-urlencode "limit=20"
```

Accepted aliases are `DELAYED` for `scheduled`, `QUEUED` for `queued`, `WAITING` for `waiting`, `EXECUTING` for `running`, `COMPLETED` for `succeeded`, `FAILED` for `failed`, and either `CANCELED` or `CANCELLED` for `cancelled`. Scheduled-only queries sort by scheduled time ascending. Other queries sort by creation time descending.

The response contains `runs`, `nextCursor` and `consistency: "eventual_read_index"`. Rows include `run_id`, `tenant_id`, `project_id`, `environment`, `task_id`, `release_id`, `pool`, `queue_name`, `tags`, `tags_json`, `scheduled_for_ms`, `status`, `attempt_count`, `error_code`, `error_message`, `created_at_ms` and `updated_at_ms`. The index may lag or skip intermediate states. Read the detail endpoint to confirm an outcome.

## Cancellation, dead letters and replay

| Request | Response and effect |
| --- | --- |
| `POST /v1/runs/{runId}/cancel` | No body required. Returns `{runId,status}`. Pending work can move directly to `cancelled`. Assigned work enters `cancelling` first. A terminal run includes `alreadyTerminal: true` |
| `GET /v1/dlq` | Returns `{entries}` with the 100 most recent dead letters by failure time. Each row has `run_id`, `project_id`, `environment`, `task_id`, `release_id`, `error_code`, `error_message`, `failed_at_ms` and `replayed_run_id` |
| `POST /v1/runs/{runId}/replay` | No body required. Success returns `202` with the trigger response plus `replayedFrom` and records the new ID on the matching dead letter. A missing original returns `404 ORIGINAL_RUN_NOT_FOUND` |

```bash
curl -fsS -H "$auth" "$api/dlq" | jq '.entries[] | {run_id, error_code, replayed_run_id}'
```

By default, replay uses the original input and release. It keeps the task, pool, queue, concurrency key and tags. The response's `replayedFrom` identifies the source run. Each request can create another run. To replace the entire input and use the current default release, send the following JSON body.

```json
{ "releaseMode": "latest", "input": { "rows": [4, 8] } }
```

Both fields are optional. `releaseMode` accepts `original` or `latest`. Invalid options return `400 INVALID_REPLAY_REQUEST`. When reusing stored input, an invalid reference returns `409 REPLAY_INPUT_INVALID`, missing object storage data returns `410 REPLAY_INPUT_UNAVAILABLE` and a storage read failure returns `503 REPLAY_INPUT_READ_FAILED`.

## Logs and artifacts

Both read endpoints also accept a read token for this run.

- `GET /v1/runs/{runId}/logs` returns `{runId,chunks,entries}`. It reads up to 50 log chunks, each containing multiple entries. Typical fields are `ts`, `stream`, `level`, `message` and `meta`. Sort by `ts` for chronological order.
- `GET /v1/runs/{runId}/artifacts` returns `{runId,artifacts}` with up to 100 objects across attempts. Each has `name`, `r2Key`, `sizeBytes`, `uploadedAt` and a `downloadUrl` valid for 900 seconds. Use `r2Key` to distinguish files with identical names.

```bash
curl -fsS -H "$auth" "$api/runs/$run_id/logs" | jq '.entries | sort_by(.ts)'
url=$(curl -fsS -H "$auth" "$api/runs/$run_id/artifacts" |
  jq -er '.artifacts[] | select(.name == "report.csv") | .downloadUrl' | head -n 1)
test -n "$url" && curl -fsS "$url" -o report.csv
```

Neither endpoint returns a pagination cursor. An empty list simply means no objects were found. Request the artifact list again when a download URL expires.
