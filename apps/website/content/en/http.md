# HTTP API overview

FlareTask exposes a JSON API for submitting tasks and inspecting their results. Your server can issue a short-lived read token when a user needs to follow a single run.

## Connect to the control plane

Set `TASK_PLATFORM_API_URL` to the deployment origin without `/v1`. Inject `TASK_PLATFORM_API_KEY` from a secure configuration source. Examples use Bash, curl and jq. Substitute your deployment, task names and IDs.

```bash
export TASK_PLATFORM_API_URL="https://api.example.com"
curl -fsS "$TASK_PLATFORM_API_URL/healthz"
curl -fsS "$TASK_PLATFORM_API_URL/v1/releases" \
  -H "Authorization: Bearer $TASK_PLATFORM_API_KEY"
```

A successful health check confirms gateway availability. Check that `defaultReleaseId` points to a ready release containing your task. See the [deployment guide](./deployment) to publish a release.

## Credentials and permissions

| Credential | Transport | Access |
| --- | --- | --- |
| Project API key | `Authorization: Bearer …` | Selects a tenant, project and environment. Access depends on the assigned scopes. Keep it on the server |
| Run read token | Same header | Detail, wait, logs and artifact listing for one run |
| Attempt token | Same header | Issued with a task assignment for callbacks, logs, uploads and child orchestration |
| Runner credential | `token` query parameter on WSS upgrade | A registered runner token for self-hosted agents or an authorized non-production project key for development |
| Object download link | Complete signed URL | Anyone holding the URL can read one object until expiry without an extra header |

Project keys use `runs:read`, `runs:write`, `releases:read`, `releases:write`, `secrets:read` and `secrets:write`. Grant read and write separately. Sending [workflow events](./http-runs) requires `runs:write`. Schedules use `releases:read`, and the dead-letter queue uses run permissions. Runner connection and revocation use `runners:connect` and `runners:revoke`. A key with `*` has full access. Browser integrations need a suitable proxy or cross-origin policy.

## Let a user follow one run

Trigger a deployed task from your server and request `issuePublicReadToken` to receive `publicAccessToken`. Pass `{}` for the default 900 seconds or specify an integer `ttlSec` from 30 through 86,400.

```bash
response=$(curl -fsS "$TASK_PLATFORM_API_URL/v1/runs" \
  -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"taskId":"report.build","input":{"period":"2026-10"},"idempotencyKey":"report:2026-10","issuePublicReadToken":{"ttlSec":600}}')
run_id=$(jq -er '.runId' <<<"$response")
read_token=$(jq -er '.publicAccessToken' <<<"$response")
curl -fsS "$TASK_PLATFORM_API_URL/v1/runs/$run_id" \
  -H "Authorization: Bearer $read_token"
```

Share only `runId` and `publicAccessToken` with the authorized viewer. Redact sensitive information before writing outputs, logs or artifacts, since the viewer can read them too. The token cannot list, trigger, cancel or replay runs, manage releases or read other runs. There is no dedicated refresh endpoint.

## Request and response conventions

- Use HTTPS and `application/json`. Bundle and artifact uploads take raw bytes. Encode path segments individually and pass query parameters with `--data-urlencode`.
- Most successes return `200`. Uploads return `201`. Accepted runs and log batches return `202`. Check the run status for the execution outcome.
- Timestamp fields ending in `Ms` or `_ms` use Unix milliseconds. `Sec` indicates seconds. Prefer the UTC `Z` suffix on ISO dates. List rows may use snake_case while details use camelCase.
- The `runId` includes a shard index. Keep the exact ID returned by the server. When retrying a trigger, reuse the original `idempotencyKey` and identical input.

## Public endpoints and downloads

| Request | Successful result |
| --- | --- |
| `GET /healthz` | `{"ok":true,"version":"0.2.0","env":"development"}`. The `env` field describes the control plane deployment |
| `GET /` and `GET /console` | Console HTML. Project data still requires credentials |
| `GET /v1/r2/signed?key=…&exp=…&sig=…` | Raw bytes with the stored Content-Type. The `exp` field uses Unix seconds. Invalid or expired signatures return `403` and missing objects return `404` |

Use the complete `downloadUrl` from the artifact list. Preserve all query parameters. The URL has an independent expiry, so avoid forwarding or logging signed links.

## Handle errors

Check the HTTP status first, then parse available JSON error fields. Common fields include `error`, `message` and `details`. Execution callbacks can return `accepted` and `reason`. Gateway and runtime failures may have non-JSON bodies.

```json
{
  "error": "IDEMPOTENCY_CONFLICT",
  "message": "Idempotency key already used with different taskId or input payload",
  "existingRunId": "run_s0_0abcd1234efgh5678ij"
}
```

| Status | Recommended action |
| --- | --- |
| `400` | Check validation details, delay syntax or the uploaded file digest |
| `401`, `403` | Check credentials, expiry, run ID and pool permissions |
| `404` | Verify the environment, release, task, run or object exists |
| `409` | Check for an idempotency conflict, a pending release or a stale lease |
| `410`, `422` | Select a ready release that accepts new runs |
| Network error or `5xx` | Check the write outcome before retrying. Use bounded backoff for safe retries |

Continue to [runs and artifacts](./http-runs), [releases and administration](./http-releases) or the [runner protocol](./protocol).
