# Runner protocol & execution callbacks

> [!NOTE] Who needs this page?
> Application developers never touch this protocol—`@flaretask/sdk`, Cloudflare Containers and `@flaretask/agent` implement all of it automatically. Use this specification only if you are implementing a custom task executor or auditing low-level platform security.

## 1. Outbound WebSocket handshake

Self-hosted and dev runners connect outbound over TLS to:

```text
wss://api.example.com/v1/pools/{poolId}/connect?runnerId={runnerId}
Sec-WebSocket-Protocol: flaretask.v2, flaretask-auth.<base64url(token)>
```

- **Credential transport**: Pass the runner token via RFC 6455 `Sec-WebSocket-Protocol` (`flaretask-auth.<base64url(token)>`) or `Authorization: Bearer <token>` so secrets never appear in URL query logs (legacy `?token=` query parameter remains accepted only for backwards compatibility).
- **Self-hosted agents**: Authenticate with their registered runner token (verified against D1 `runners.token_hash`, active status, tenant and `allowed_projects_json` both at upgrade and dispatch).
- **Development runners (`dev:*`)**: Authenticate with a non-production project API key (`runners:connect` or `*`), rejecting `prod` and `production` environments.
- Returns `101 Switching Protocols` on success, `401`/`403` on auth failure, or `409 RUNNER_ALREADY_CONNECTED` if an identical `runnerId` is already live in that pool.

## 2. Registration & capacity frames

Messages are single JSON objects discriminated by `type` (`protocolVersion: 2`). Send `register` immediately after connecting and wait for `registered`:

```json
{
  "type": "register",
  "runnerId": "gpu-node-01",
  "runnerKind": "self-hosted",
  "sessionId": "session-001",
  "protocolVersion": 2,
  "arch": "linux/amd64",
  "totalSlots": 4,
  "capabilities": ["gpu", "ffmpeg"]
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

After receiving `registered` (and whenever free slots change), send `reportCapacity` with `runnerId`, `sessionId`, `freeSlots` and `activeAttempts` (`[{ runId, attemptId, leaseId, slotId }]`). Terminate any stale local processes listed in `killOrphans`.

## 3. Assignment & execution lifecycle

When dispatching work, the pool sends an `execute` frame carrying:

| Payload field | Contents |
| --- | --- |
| `runId`, `attemptId`, `attemptNumber`, `maxAttempts`, `leaseId`, `slotId` | Attempt & lease identifiers (echo verbatim on all callbacks) |
| `projectId`, `environment`, `taskId`, `releaseId`, `idempotencyKey` | Target task identity |
| `timeoutSec`, `leaseDurationSec`, `runtimeProfile`, `machine` | Execution limits and memory/concurrency tier preset (`io`, `lite`, `basic`, `standard-1`..`standard-4`) |
| `input`, `completedSteps`, `workflowResumes` | Inline JSON or signed R2 reference (`{kind:"inline",json}` / `{kind:"r2",presignedGetUrl,sha256}`), plus prior step checkpoints and workflow resume history |
| `bundles` | `{codeUrl, codeSha256, depsUrl?, depsSha256?}` signed R2 bundle links (verify SHA-256 before unpacking) |
| `attemptToken`, `secrets` | Short-lived attempt JWT and pool-filtered runtime secrets (pass via child stdin/IPC, never in CLI args or logs) |

### WebSocket frame exchange

| Frame | Direction & contract |
| --- | --- |
| `ack` | Runner → Pool within `20s` (`45s` for managed containers): `{type:"ack", runId, attemptId, leaseId, slotId}` |
| `heartbeatBatch` | Runner → Pool every `heartbeatIntervalSec`: up to 500 active leases with optional `progressPct` (`0–100`) and `progressMessage` |
| `heartbeatResult` | Pool → Runner: `{results:[{runId, attemptId, leaseId, valid, shouldCancel, leaseUntilMs?}]}`. Terminate immediately if `!valid || shouldCancel` |
| `stepCommit` | Runner → Pool: commits `{stepKey, output}` checkpoint reference |
| `complete` | Runner → Pool: `{ok:true, output}`, `{ok:true, suspend}` (workflow wait), or `{ok:false, error:{code, message, retryable, stack?, exitCode?}}` |
| `completeAck` | Pool → Runner: `{runId, attemptId, accepted, reason?}` |
| `cancel` / `cancelAck` | Pool requests termination of a specific `leaseId`; runner confirms `{terminated: true}` after the process exits |
| `kick` | Pool → Runner on credential revocation (`close` code `4001`; `4002` = invalid frame; `4003` = identity mismatch) |

## 4. Workflow suspension payload

When a [`workflow()`](./workflows) hits a pending wait (`Symbol.for("@flaretask/workflow/suspend")`), skip `onSuccess` / `onFailure` hooks, flush logs and send `suspend` instead of `output`:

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

The scheduler stores the wait (`sleep`, `event` or `child`), releases the active lease and frees the runner slot. On wake, a brand-new `attemptId`, `leaseId` and `attemptToken` are issued under the same `runId` and `attemptNumber`.

## 5. HTTP attempt callbacks, live logs & artifacts

Managed supervisors (and fallback HTTP paths) authenticate callbacks with `Authorization: Bearer <attemptToken>`:

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/attempts/ack` | Acknowledge lease (`{accepted, leaseUntilMs}`) |
| `POST /v1/attempts/heartbeat` | Renew active lease and check `shouldCancel` |
| `POST /v1/attempts/step` | Commit a step checkpoint (`409 step_conflict` if mutated; offloads `>128 KiB` outputs to R2 beforehand) |
| `POST /v1/attempts/complete` | Report `output`, `suspend` or `error` |
| `POST /v1/attempts/trigger-child` & `GET /v1/attempts/child/{runId}/wait` | Trigger or wait on child tasks linked via `parentRunId` |
| `POST /v1/logs/ingest` | Stream incremental log batches (`1–500` entries per batch, max `2 MiB` body; official runners flush every `2.5s` up to `5,000` lines and flush final logs on timeout/cancel) |
| `POST /v1/artifacts/upload?name=...` | Upload raw artifact bytes (up to `64 MiB` single POST; for files up to `512 MiB` use `POST /v1/artifacts/upload/multipart?action=start|part|complete|abort`), returning `{id, name, r2Key, sha256, sizeBytes, contentType, downloadUrl}` |
