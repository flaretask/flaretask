# HTTP API authentication & tokens

FlareTask exposes a clean JSON HTTP API under `/v1`.

> [!TIP] Building with TypeScript or Node.js?
> You rarely need to call these HTTP routes directly—[`@flaretask/sdk`](./trigger) wraps every endpoint with full TypeScript types. Use this HTTP reference when triggering or polling jobs from **Python, Go, PHP, Ruby, Rust** or shell scripts.

## 1. Base URL & health check

Set `TASK_PLATFORM_API_URL` to your deployment root URL (without `/v1`) and keep `TASK_PLATFORM_API_KEY` in server-side configuration (`npm run env` in your task folder prints both):

```bash
export TASK_PLATFORM_API_URL="https://api.example.com"

curl -fsS "$TASK_PLATFORM_API_URL/healthz"
curl -fsS "$TASK_PLATFORM_API_URL/v1/releases" \
  -H "Authorization: Bearer $TASK_PLATFORM_API_KEY"
```

- `GET /healthz` is public and returns `{"ok":true,"version":"0.3.2","env":"production"}`.
- `GET /v1/releases` verifies your API key and shows `defaultReleaseId` for the environment bound to that key.

## 2. Credential types & permission scopes

| Credential | How to send it | What it can access |
| --- | --- | --- |
| **Project API key** | `Authorization: Bearer <key>` | Bound to one project and environment. Keep strictly on your backend server |
| **Single-run read token** | `Authorization: Bearer <token>` | Short-lived read-only token (`publicAccessToken`) scoped to **one `runId`**—can read status, wait, logs and artifacts for that run only |
| **Attempt token** | `Authorization: Bearer <token>` | Issued automatically to a runner for heartbeats, logs, uploads and child runs |
| **Runner token** | `Sec-WebSocket-Protocol: flaretask.v2, flaretask-auth.<base64url>` (or `Authorization: Bearer`) on `wss://` upgrade | Authenticates [self-hosted agents or dev runners](./runners) without putting secrets in URL query logs |
| **Signed download URL** | Query params `?key=…&exp=…&sig=…` | Time-limited URL returned by artifact/output APIs; needs no extra header |

### Project API key scopes

Guided deployments issue a project key containing `releases:read`, `releases:write`, `runs:read`, `runs:write`, `runs:input:read`, `secrets:read`, `secrets:write` and `runners:revoke` (a `*` scope grants full access). Notice that reading unmasked original payloads (`GET /v1/runs/{runId}/input`) specifically requires `runs:input:read` or `*`.

## 3. Issue a short-lived read token for one run

Want a frontend client or external partner to follow **one specific job** without exposing your project API key? Pass `issuePublicReadToken` when creating the run:

```bash
response=$(curl -fsS "$TASK_PLATFORM_API_URL/v1/runs" \
  -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "taskId": "report.summary",
    "input": { "rows": [10, 20] },
    "issuePublicReadToken": { "ttlSec": 600 }
  }')

run_id=$(jq -er '.runId' <<<"$response")
read_token=$(jq -er '.publicAccessToken' <<<"$response")

curl -fsS "$TASK_PLATFORM_API_URL/v1/runs/$run_id" \
  -H "Authorization: Bearer $read_token"
```

- `ttlSec` defaults to `900` seconds (15 minutes) and accepts `30–86,400` seconds.
- Because the holder of `publicAccessToken` can read that run’s output, logs and artifacts, never log raw secrets inside your task.

## 4. Conventions & HTTP error codes

- **Content types**: JSON endpoints expect `Content-Type: application/json`. Archive and artifact uploads take raw bytes (`Content-Type: application/gzip` or your file’s media type).
- **Timestamps**: Fields ending in `Ms` / `_ms` use Unix milliseconds; fields ending in `Sec` use integer seconds.
- **Response codes**: `200` for reads/updates, `201` for uploaded objects, and `202` when an async run or log batch is accepted.

```json
{
  "error": "IDEMPOTENCY_CONFLICT",
  "message": "Idempotency key already used with different taskId or input payload",
  "existingRunId": "run_s0_0abcd1234efgh5678ij"
}
```

| HTTP status | Meaning & recommended action |
| --- | --- |
| `400` | Validation failure, malformed `delay` string or SHA-256 digest mismatch |
| `401` / `403` | Missing, expired or under-scoped token |
| `404` | Run, task ID, release or object does not exist in this project environment |
| `409` | `IDEMPOTENCY_CONFLICT` (same key, different payload) or `RELEASE_NOT_READY` |
| `410` / `422` | Target release was drained (`RELEASE_DEPRECATED`) or failed to build |
| `413` | `PAYLOAD_TOO_LARGE` (single PUT bundles/artifacts cap at `64 MiB`, multipart uploads support up to `512 MiB`; log batches cap at `2 MiB`) |
| `5xx` / network drop | Retry safely with bounded backoff—always reuse the same `idempotencyKey` when retrying `POST /v1/runs` |

Continue to [Runs, logs & files](./http-runs), [Releases & schedules](./http-releases), or the [Runner protocol](./protocol).
