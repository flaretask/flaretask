# Runner protocol and attempt callbacks

This reference is for custom executors and platform operators. Application code can use `@flaretask/sdk` or the [runs API](./http-runs) and let a runner manage leases, heartbeats and acknowledgments.

## Establish a WebSocket connection

Self-hosted and dev runners open an outbound connection to `wss://api.example.com/v1/pools/{poolId}/connect?runnerId=…&token=…`. Encode the pool ID and query values separately. Use TLS and redact token-bearing URLs from logs. Each connection represents one runner. The `runnerId` must contain 1–128 characters.

- Self-hosted agents use their registered runner token. The control plane checks its digest, active status, pool, tenant and allowed projects. It rechecks authorization at dispatch.
- Development machines connect to a `dev:` pool. The `flaretask dev` command reads the full connection path from `TASK_PLATFORM_WS_URL` and a non-production project key from `TASK_PLATFORM_DEV_TOKEN`. The key requires `*` or `runners:connect`. Set `TASK_PLATFORM_PROJECT_ID` and `TASK_PLATFORM_ENV` to match the key. The environments `prod` and `production` are blocked.
- A successful upgrade returns `101`. Missing parameters return `401`, invalid credentials or scope return `403` and a duplicate live runner returns `409 RUNNER_ALREADY_CONNECTED`.

## Register and report capacity

Send one JSON object per frame, using `type` as the discriminator. Send `register` first and wait for `registered`. The two frames below show the exchange.

```json
{
  "type": "register",
  "runnerId": "agent-a",
  "runnerKind": "self-hosted",
  "sessionId": "session-001",
  "protocolVersion": 2,
  "arch": "linux/amd64",
  "totalSlots": 2,
  "capabilities": []
}
```

```json
{
  "type": "registered",
  "sessionId": "session-001",
  "heartbeatIntervalSec": 15,
  "killOrphans": []
}
```

Set `protocolVersion` to `2`. Supported `arch` values are `linux/amd64` and `linux/arm64`. Set `totalSlots` to an integer from 1 to 1,024 and `capabilities` to an array of strings. Dev machines send `runnerKind: "dev"` and `devScope: {projectId,environment}`. Registration must match the connection identity. Use a new `sessionId` for each connection.

The `registered` frame gives the heartbeat interval and any orphan attempts to terminate. Each `killOrphans` item includes `runId`, `attemptId` and `leaseId`. After registration and whenever capacity changes, send `reportCapacity` with `runnerId`, `sessionId`, `freeSlots` and `activeAttempts`. Each active attempt includes `runId`, `attemptId`, `leaseId` and `slotId`.

## From assignment to completion

The `payload` in an `execute` frame describes one attempt. A run can have multiple attempts. Always use the current assignment's identifiers.

| Field | Purpose |
| --- | --- |
| `runId`, `projectId`, `environment`, `taskId`, `releaseId` | Run and release identity |
| `attemptId`, `attemptNumber`, `maxAttempts`, `leaseId`, `slotId` | Attempt identity, one-based attempt number, limit, lease and slot |
| `leaseDurationSec`, `timeoutSec`, `runtimeProfile`, `idempotencyKey` | Lease duration, execution deadline, runtime and business idempotency key |
| `input`, `completedSteps` | Input reference and committed output references indexed by `stepKey` for replay on retry or wake |
| `workflowResumes` | Present for [workflows](./workflows), initially `{}`. Each completed wait key maps to `{wait, outcome, data?}` where `outcome` is `ready` or `timeout` |
| `bundles` | Optional `{codeUrl,codeSha256,depsUrl?,depsSha256?}`. Dev runners load local source. Verify digests before unpacking |
| `attemptToken`, `secrets` | Attempt callback credential and optional pool-filtered environment variables. Keep both out of logs and build outputs |

References use `{kind:"inline",json,sizeBytes}` or `{kind:"r2",r2Key,sha256,sizeBytes,presignedGetUrl?}`. Retrieve raw bytes from the signed URL and verify the digest. Bundle and input URLs typically last 600 seconds.

| Direction and frame | Payload and behavior |
| --- | --- |
| Runner → `ack` | Echo `runId`, `attemptId`, `leaseId` and `slotId`. The acknowledgment deadline is 20 seconds for pull runners and 45 seconds for managed execution |
| Runner → `heartbeatBatch` | Include `runnerId`, `sessionId` and up to 500 `leases`. Each item includes `runId`, `attemptId`, `leaseId` and optionally `progressPct` (0–100) and `progressMessage` (up to 256 characters) |
| Control plane → `heartbeatResult` | Each `results` item includes those three IDs, `valid`, `shouldCancel` and optional `leaseUntilMs`. Stop an attempt immediately if invalid or cancellation is requested |
| Runner → `stepCommit` | Three IDs plus `stepKey` and an `output` reference. Identical commits deduplicate. A different value for the same key conflicts. Use the HTTP callback for an acknowledgment |
| Runner → `complete` | Three IDs plus `slotId` and `ok`. Send an `output` reference on success, an `error` object on failure or a `suspend` object on a workflow wait |
| Control plane → `completeAck` | Inspect `runId`, `attemptId`, `accepted` and optional `reason`. Acceptance means the scheduler recorded the result. The run may still fail or retry |
| Control plane → `cancel` | Three IDs and `reason`. Stop only the process matching the lease so a newer attempt survives |
| Runner → `cancelAck` | Three IDs plus `slotId` and `terminated`. Confirm `true` only after termination |
| Control plane → `kick` | Includes `reason`. Stop accepting work. Replace revoked credentials before reconnecting |

```json
{
  "type": "complete",
  "runId": "run_s0_0abcd1234efgh5678ij",
  "attemptId": "att_example",
  "leaseId": "lse_example",
  "slotId": "slot_example",
  "ok": true,
  "output": {"kind":"inline","json":{"rows":3},"sizeBytes":10}
}
```

On failure, include `code`, `message` and `retryable` in `error`, with optional `stack` and `exitCode`. A missed acknowledgment or expiry of the lease plus disconnect grace period can cause reassignment. Stale leases cannot overwrite newer results. Close code `4001` indicates revocation, `4002` a protocol validation error and `4003` an identity or environment mismatch.

## Suspend and resume a workflow

Pass `workflowResumes` to the SDK's execution context alongside the current attempt credentials. Preserve the difference between an empty history and an absent field. Before serializing a workflow return value, inspect `result?.[Symbol.for("@flaretask/workflow/suspend")]` in the same process. If present, validate the wait with `WorkflowWaitSchema`, skip success and failure hooks, and send this completion body. On WebSocket add `type: "complete"` and the four assignment IDs.

```json
{
  "ok": true,
  "suspend": {
    "kind": "event",
    "key": "1:event",
    "name": "publish",
    "approval": true,
    "timeoutMs": 86400000
  }
}
```

A wait has a `key` of 1–128 characters. Preserve the SDK's key verbatim. A `sleep` wait carries `untilMs` in Unix milliseconds. An `event` wait carries `name` and optional positive `timeoutMs` and `approval: true`. A `child` wait carries its `runId`. The scheduler requires a direct child on the same shard and release. Include neither `output` nor `error` when suspending.

Commit steps before suspension and check for `accepted: true`. The scheduler releases the active lease and stores one pending wait. If the event is buffered or the child already finished, the response may already show `queued`. A wake gets a new `attemptId`, `leaseId` and token, with the same `runId` and `attemptNumber`. Never send a final success for the old assignment.

## Attempt HTTP callbacks

Send `Authorization: Bearer <attemptToken>`. The scheduler derives the run, attempt and lease from this token. The example assumes the executor temporarily supplies the token as `ATTEMPT_TOKEN`. Its lifetime is the task timeout plus 300 seconds. Renew the scheduling lease separately.

```bash
curl -fsS "$TASK_PLATFORM_API_URL/v1/attempts/heartbeat" \
  -H "Authorization: Bearer $ATTEMPT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"progressPct":50,"progressMessage":"Rendering"}'
```

| Request | Body and response |
| --- | --- |
| `POST /v1/attempts/ack` | Send `{}`. Returns `{accepted,leaseUntilMs}`. A repeat may include `deduplicated:true` |
| `POST /v1/attempts/heartbeat` | Send `{}` or the progress fields. Returns `{results}`. Check each `valid` and `shouldCancel` value |
| `POST /v1/attempts/step` | Send `{stepKey,output}` with an output reference. Returns `{accepted:true}` or `409 step_conflict` for a changed result |
| `POST /v1/attempts/complete` | Send `{ok:true,output}`, `{ok:true,suspend}` or `{ok:false,error}`. Returns `{accepted,status}` and `nextRetryMs` for a pending retry |
| `POST /v1/attempts/trigger-child` | Uses the [trigger body](./http-runs) and requires an active lease. The platform sets `parentRunId` to the current run and returns `202` with the trigger response |
| `GET /v1/attempts/child/{runId}/wait` | Use the returned child ID. The `timeoutSec` range is 1–25 seconds, default 20. The returned run detail can be nonterminal. Lookup uses the attempt token's project and environment |

Missing credentials return `401`. Expired or incorrect tokens return `403`. A stale lease may cause a `409` with `reason` or `error`. Stop execution in that case. A parent waiting through `triggerAndWait` occupies a slot. Leave spare capacity for children and avoid sharing a single-concurrency queue between parent and child.

## Upload logs and artifacts

- `POST /v1/logs/ingest` accepts `{runId,attemptId,entries}`. Both IDs must match the token. Send 1–500 entries per batch. Each includes integer milliseconds `ts`, `stream` (`stdout`, `stderr`, `sdk`), `message`, optional `level` (`debug`, `info`, `warn`, `error`, default `info`) and optional `meta` object. Success returns `202` with `{ingested,key}`.
- `POST /v1/artifacts/upload?name=report.csv` requires an active lease. Send raw bytes and a Content-Type, defaulting to `application/octet-stream`. The name defaults to `artifact.bin`. Characters outside ASCII letters, digits, periods, underscores and hyphens become underscores. A repeated name in one attempt overwrites the file. Success returns `201` with `{id,name,r2Key,sha256,sizeBytes,contentType,downloadUrl}`. The link lasts 3,600 seconds.

## Restricted internal endpoints

Only the instance controller should call the managed supervisor's `GET /healthz`, `POST /execute` and `POST /cancel`. Execution takes `executePayload`, a callback origin and optional secrets, returning `202` on acceptance. Cancellation takes `attemptId` and `leaseId` and returns `{terminated,reason?}`. Lease grants, pool dispatch and schedule synchronization use internal bindings. Keep these routes off the public internet.

Only isolated development deployments should expose `POST /v1/dev/run-alarm` and `POST /v1/dev/empty-r2`. Both require a write-capable project key. The first drives scheduler tests. The second empties the entire bound bucket across all projects. Disable these test routes in production.
