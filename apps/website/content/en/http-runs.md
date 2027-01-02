# Runs, logs & files HTTP API

Submit background runs, poll or long-poll their results, send events to waiting workflows, and fetch streamed logs or uploaded files over HTTP.

## 1. Submit a run (`POST /v1/runs`)

Send JSON authenticated with your [project API key](./http):

```bash
api="$TASK_PLATFORM_API_URL/v1"
auth="Authorization: Bearer $TASK_PLATFORM_API_KEY"

result=$(curl -fsS "$api/runs" -H "$auth" -H "Content-Type: application/json" -d '{
  "taskId": "report.summary",
  "input": { "rows": [10, 20] },
  "idempotencyKey": "monthly:2027-01",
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

Both newly created and deduplicated submissions return `202 Accepted`.

| Request field | Rules & defaults |
| --- | --- |
| `taskId` | **Required.** Published task ID (`1–128` chars) |
| `input` | JSON value passed to `run()` (use `null` for no input). Payloads over `128 KiB` automatically offload to R2 |
| `idempotencyKey` | Optional (`1–256` chars). Reusing the same key + identical JSON input returns the original `runId` (`deduplicated: true`); changing task or input returns `409 IDEMPOTENCY_CONFLICT` |
| `idempotencyKeyTtlSec` | `1–31,536,000` seconds (default `604,800` = 7 days) |
| `delay` / `runAt` / `delaySec` | Delay duration (`"30s"`, `"1h30m"`), UTC ISO timestamp, or integer seconds |
| `tags` | Up to `16` string tags (`1–64` chars each) |
| `concurrencyKey` | `1–256` chars. Pass explicitly from HTTP clients when using per-customer concurrency limits (e.g. `"account:42"`) |
| `queueOverride`, `poolOverride` | Optional queue name (`1–128` chars) or execution pool (`"cloudflare"` / `"self-hosted:..."`) |
| `preferredReleaseId`, `releaseMode` | Defaults to environment active release with `strict-with-grace` (`120s` wait); also supports `strict` or `latest` |
| `issuePublicReadToken` | Pass `{}` or `{"ttlSec":600}` to receive a single-run `publicAccessToken` |

## 2. Retrieve status or long-poll (`GET /v1/runs/{runId}` & `/wait`)

Both endpoints accept either your project API key or a single-run `publicAccessToken` and return the same JSON object. `/wait` holds a single event-driven long-poll inside the Scheduler Durable Object for up to `timeoutSec` (`1–25` seconds, default `20`) and returns immediately as soon as the run reaches a terminal state (`succeeded`, `failed`, `cancelled`):

```bash
curl -fsS -H "$auth" "$api/runs/$run_id"
curl -fsS -H "$auth" "$api/runs/$run_id/wait?timeoutSec=20"
```

| Response field | Description |
| --- | --- |
| `runId`, `taskId`, `releaseId`, `projectId`, `environment` | Run identity and bound release |
| `status`, `attemptCount`, `maxAttempts` | Current state (`scheduled`, `queued`, `leased`, `running`, `waiting`, `retry_wait`, `cancelling`, or terminal `succeeded` / `failed` / `cancelled`) |
| `workflow`, `waitingFor`, `waitDeadlineMs` | Present on [workflows](./workflows) when paused (`sleep`, `event`, or `child`) |
| `output` | `null` while running; `{"kind":"inline","json":...,"sizeBytes":...}` for normal JSON; or `{"kind":"r2","r2Key":...,"presignedGetUrl":...}` for outputs over `128 KiB` |
| `error` | `null` or `{"code","message","retryable","stack"?,"exitCode"?}` |

*(After the 7-day hot retention window in the scheduler Durable Object expires, `GET /v1/runs/{runId}` automatically falls back to D1 for up to 30 days—preserving full inline or freshly signed R2 `output`, `concurrencyKey`, and `parentRunId`.)*

## 3. Read original input (`GET /v1/runs/{runId}/input`)

Requires a project key with `runs:input:read` or `*` (never accessible with a public read token). Returns `{"runId":"...","input":...}` with `Cache-Control: private, no-store`.

## 4. Send an event or approval to a workflow (`POST /v1/runs/{runId}/events`)

Requires `runs:write`:

```bash
curl -fsS "$api/runs/$run_id/events" -H "$auth" -H "Content-Type: application/json" -d '{
  "name": "publish",
  "data": true,
  "idempotencyKey": "review-782",
  "waitKey": "1:event"
}'
```

- `name` (`1–128` chars matching `^[a-zA-Z0-9._:-]+$`), `data` (JSON up to `128 KiB`; boolean required for `waitForApproval`), and `idempotencyKey` (`1–256` chars) are required.
- Pass `waitKey` (copied from `waitingFor.key`) to target one exact approval prompt; omit `waitKey` when allowing early webhook events to buffer in arrival order.

## 5. Search, cancel, replay & inspect logs/files

### Search runs (`GET /v1/runs`)

```bash
curl -fsSG -H "$auth" "$api/runs" \
  --data-urlencode "status=failed" \
  --data-urlencode "taskId=report.summary" \
  --data-urlencode "limit=20"
```

Supports `taskId`, `tag`, comma-separated `status` (or uppercase aliases `DELAYED`, `QUEUED`, `WAITING`, `EXECUTING`, `COMPLETED`, `FAILED`, `CANCELLED`), `limit` (`1–200`, default `50`) and `cursor` (`nextCursor`).

### Cancel, DLQ & replay

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/runs/{runId}/cancel` | Requests cancellation (`{runId, status}`) |
| `POST /v1/runs/{runId}/replay` | Starts a fresh run (`202`). Optional JSON body `{"releaseMode":"latest","input":{...}}` switches to the newest default release or replaces input |
| `GET /v1/dlq` | Lists the 100 most recent permanently failed runs (`{entries}`) and any `replayed_run_id` |

### Streamed logs & uploaded files

- **`GET /v1/runs/{runId}/logs`** — Returns `{runId, chunks, fetchedChunks, truncated, nextCursor, entries}`, paginating up to **2,500 log chunks** from R2 in parallel batches sorted chronologically by `ts` (returns `404` if `runId` does not exist). Pass `?cursor=<nextCursor>` on subsequent polls to fetch only newly written delta chunks!
- **`GET /v1/runs/{runId}/artifacts`** — Returns `{runId, artifacts}` (up to 100 uploaded files), each including a signed `downloadUrl` valid for 900 seconds:

```bash
curl -fsS -H "$auth" "$api/runs/$run_id/logs" | jq '.entries'
curl -fsS -H "$auth" "$api/runs/$run_id/artifacts" | jq '.artifacts'
```
