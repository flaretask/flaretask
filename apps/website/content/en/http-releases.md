# Releases, schedules and secrets

Use `flaretask deploy` for routine releases. Call the endpoints below when a build pipeline needs to control upload, verification and promotion separately.

## GET /v1/releases

Use a [project API key](./http). Save the current default ID before switching releases so you can roll back. Later examples reuse `api` and `auth`.

```bash
api="$TASK_PLATFORM_API_URL/v1"
auth="Authorization: Bearer $TASK_PLATFORM_API_KEY"
curl -fsS -H "$auth" "$api/releases" | jq '{
  defaultReleaseId, releases: [.releases[] | {release_id, status}]
}'
```

The response contains a nullable `defaultReleaseId` and a `releases` array. It returns up to 50 releases, newest first. Adding `?taskContentHash=…` returns the 20 newest matches. Each row has `release_id`, `commit_sha`, `task_content_hash`, `status`, `runtime_profile`, `manifest_json`, `created_at_ms` and `updated_at_ms`. Decode `manifest_json` as a JSON string.

The CLI may reuse an existing `ready` release. Inspect `defaultReleaseId` to verify which release receives default traffic.

## PUT /v1/releases/artifacts/{kind}/{sha256}

Upload raw archive bytes with `Content-Type: application/gzip`. The `kind` segment accepts lowercase letters, digits and hyphens. The CLI uses `code`, `deps-linux-amd64` and `deps-linux-arm64`. The `sha256` segment is the 64-character lowercase hex digest of the uploaded bytes.

Success returns `201` with `{r2Key,sha256,sizeBytes}`. A mismatch returns `400` with `{error:"SHA256_MISMATCH",expected,actual}`. Copy the returned object keys into the manifest. The `.tar.gz` files use FlareTask's gzip-compressed `TPB1` format. Generate them with the CLI.

This Bash example requires jq, an installed CLI and an empty `BUILD_DIR`. Set `TASK_PLATFORM_PROJECT_ID` and `TASK_PLATFORM_ENV` to match the project key. For native dependencies, check compatibility on each target architecture before publishing. The current builder reuses one dependency archive for both architectures.

```bash
set -euo pipefail
flaretask build --out "$BUILD_DIR"
manifest=$(cat "$BUILD_DIR/manifest.json")

upload_bundle() {
  local kind="$1" file="$2" digest="$3"
  curl -fsS -X PUT -H "$auth" -H "Content-Type: application/gzip" \
    --data-binary "@$file" "$api/releases/artifacts/$kind/$digest"
}

sha=$(jq -er '.codeBundle.sha256' <<<"$manifest")
code=$(upload_bundle code "$BUILD_DIR/code-${sha:0:12}.tar.gz" "$sha")
manifest=$(jq --argjson ref "$code" '.codeBundle += $ref' <<<"$manifest")

for arch in amd64 arm64; do
  sha=$(jq -er --arg arch "linux/$arch" '.depsBundles[$arch].sha256' <<<"$manifest")
  dep=$(upload_bundle "deps-linux-$arch" "$BUILD_DIR/deps-${sha:0:12}.tar.gz" "$sha")
  manifest=$(jq --arg arch "linux/$arch" --argjson ref "$dep" \
    '.depsBundles[$arch] += $ref' <<<"$manifest")
done
```

## POST /v1/releases

Send JSON containing `manifest` and `status`. Build stages are `building`, `verifying`, `ready` and `failed`. Include an optional `failureReason` on failure. The optional `setAsDefault` flag switches the default and synchronizes schedules only for a `ready` release. Success returns `200` with `{releaseId,status}`.

The example registers a verified release and leaves the current default in place. Test the release with `preferredReleaseId` on the [runs endpoint](./http-runs) before promoting it.

```bash
jq '{manifest: ., status: "ready", setAsDefault: false}' <<<"$manifest" |
  curl -fsS -H "$auth" -H "Content-Type: application/json" \
    --data-binary @- "$api/releases"
```

### Release manifest

| Field | Contents |
| --- | --- |
| `schemaVersion` | Numeric literal `2` |
| `releaseId`, `projectId`, `environment` | Nonempty strings. Generate a globally unique ID per release and match the project and environment to your key |
| `taskContentHash`, `commitSha`, `createdAt` | 64-character lowercase hex task content hash, optional commit SHA and ISO creation time |
| `runtimeProfile`, `runtimeImageDigest` | `node22-slim`, `node22-media` or `node22-browser`. Use `sha256:` followed by 64 lowercase hex characters for the image digest |
| `codeBundle`, `depsBundles` | Code reference and dependency references keyed by `linux/amd64` and `linux/arm64`. Each reference includes `r2Key`, `sha256`, `sizeBytes` and `format`. The CLI writes `tar.gz` |
| `tasks` | At least one entry. Each requires `id`, `entrypoint` and `exportName` |
| `schedules` | Defaults to an empty array. Entries have `id`, `taskId`, `cron` and optional `timezone` and `enabled` |

The CLI sets `workflow: true` on a [workflow](./workflows) entry. Omit this field for an ordinary task. The scheduler uses it to enable durable waits and events.

Task entries accept `runtime`, `machine`, `pool`, `requiredCaps`, `queueName`, `queueConcurrencyLimit` and `concurrencyLimit`. Defaults are `node22-slim` and the `cloudflare` pool. Machine presets include `lite`, `basic` and `standard-1` through `standard-4`, defaulting to `basic`. Actual resources depend on the execution environment. Both concurrency limits range from 1 to 10,000.

The `timeoutSec` default is 300 with a range of 1–604,800. The `leaseDurationSec` default is 60 with a range of 15–600. Configure retries in `retry`.

| Field | Default | Range |
| --- | --- | --- |
| `maxAttempts` | 3 | 1–20 including the initial attempt |
| `backoff` | `exponential` | `fixed` or `exponential` |
| `factor` | 2 | 1–10 |
| `initialDelayMs` | 2,000 | 200–300,000 |
| `maxDelayMs` | 120,000 | 500–3,600,000 |
| `randomize` | `true` | Boolean |
| `disconnectGraceSec` | 30 | 0–1,800 |

## Switch or drain a release

Both operations use `POST` with no body required.

| Path | Effect |
| --- | --- |
| `/v1/releases/{releaseId}/rollback` | Sets a `ready` release as the default and syncs its schedules. Returns `{defaultReleaseId,rolledBack:true}`. A missing release returns `404` and other states return `409 RELEASE_NOT_READY_FOR_ROLLBACK` |
| `/v1/releases/{releaseId}/drain` | Marks the release `draining`. Returns `{releaseId,status,activeRefCount}` with a count of unfinished runs across scheduler shards |

Switch to a different ready release and verify its schedules before draining the old one. Existing runs keep their assigned release. New requests selecting the draining release return `410`. Draining leaves the default and stored files in place. There is currently no public endpoint to delete a release permanently.

## GET /v1/schedules

Manage schedules through the default manifest's `schedules` array. Use a five-field `cron` expression such as `0 9 * * 1-5`. The `timezone` accepts an IANA zone and defaults to `UTC`. The `enabled` flag defaults to `true`. Removed schedules are disabled and may remain in the list.

```bash
curl -fsS -H "$auth" "$api/schedules" |
  jq '.schedules[] | {task_id, cron_expr, timezone, enabled, next_fire_ms}'
```

The `{schedules}` response is sorted by `schedule_id` and includes the release, queue, pool, retry settings and firing times. Both `last_fire_ms` and `next_fire_ms` can be null. Tasks receive `{scheduledAt,timezone,scheduleId}`.

## Manage environment secrets

Names must match `^[A-Za-z_][A-Za-z0-9_]*$`. Send a string `value`. The `allowedPools` array contains exact pool IDs. Omitting it or passing `null` allows all authorized non-dev pools. An empty array denies all pools. Dev runners never receive stored secrets.

| Request | Result |
| --- | --- |
| `GET /v1/secrets` | `{secrets:[{name,allowedPools,updatedAtMs}]}` sorted by name. Only metadata is returned |
| `PUT /v1/secrets/{name}` | Creates or replaces the value and pool restrictions for this environment. Returns `{name,stored:true}` |
| `DELETE /v1/secrets/{name}` | Deletes the stored value and returns `{name,deleted:true}`. Running processes may retain previously injected values |

Inject `REPORT_TOKEN` securely before running this example. Preview a bulk import with `flaretask secrets sync --dry-run`.

```bash
jq -n '{value: env.REPORT_TOKEN, allowedPools: ["cloudflare"]}' |
  curl -fsS -X PUT -H "$auth" -H "Content-Type: application/json" \
    --data-binary @- "$api/secrets/REPORT_TOKEN"
curl -fsS -H "$auth" "$api/secrets"
```

## POST /v1/pools/{poolId}/runners/{runnerId}/revoke

Encode both path IDs individually. No body is required. Use an active project key from an allowed project in the same tenant with `*` or `runners:revoke` permission.

The registered runner is marked `revoked`. Live sessions receive `kick` and disconnect. The response `{kickedSockets}` may report zero for an offline runner. A missing authorization header returns `401`. Insufficient permissions or a runner outside the pool return `403`. See the [runner protocol](./protocol).
