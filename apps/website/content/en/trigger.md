# Trigger a task

Call `trigger` on the server and return as soon as you receive a run ID. Store the ID alongside your business record so you can [retrieve the result](./runs) later.

## Use the SDK in an existing app

The [starter](./quickstart) already includes the SDK. In an existing Node.js app, install [@flaretask/sdk](https://www.npmjs.com/package/@flaretask/sdk) as a runtime dependency in the server directory.

```sh
npm install @flaretask/sdk
```

The SDK installs its own protocol dependency. If you only submit jobs, the SDK is enough. To build and publish task definitions from the same project, add the [full CLI](./cli) as a development dependency. The example below imports the task type from `workers/report.ts`. If tasks live elsewhere, share their types and adjust the import path.

## Submit from the server

Set `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` on the server. Use the root URL of your control plane. The SDK appends the `/v1` routes. This example submits the [report.summary task](./tasks).

```ts
import { tasks } from "@flaretask/sdk"
import type { summary } from "./workers/report"

export async function requestReport(reportId: string, rows: number[]) {
  const handle = await tasks.trigger<typeof summary>(
    "report.summary",
    { rows },
    {
      idempotencyKey: "report.summary:" + reportId,
      idempotencyKeyTTL: "24h",
      tags: ["report"],
    },
  )
  return { runId: handle.id, reused: handle.deduplicated }
}
```

Return run information only to people who can access the report. Keep the project API key on the server. Server code that already imports the task implementation can also call `summary.trigger({ rows })`.

Deploying with the [starter](./quickstart) leaves the existing default release unchanged. When calling that release from another service, set `TASK_PLATFORM_RELEASE_ID` to the `releaseId` in `.flaretask/release.json`.

## Configure the default client

The SDK reads environment variables automatically. In other environments, call `configure` at startup. Explicit values take precedence and successive calls merge their settings. `resetConfiguration()` clears explicit values and leaves environment variables in effect.

```ts
import { configure } from "@flaretask/sdk"

export function initialize(apiUrl: string, apiKey: string) {
  configure({ apiUrl, apiKey, defaultReleaseMode: "strict-with-grace" })
}
```

For multiple projects in the same process, create a client for each URL and key pair. This keeps concurrent requests from overwriting global configuration.

```ts
import { createTasksClient } from "@flaretask/sdk"

export function submit(apiUrl: string, apiKey: string, rows: number[]) {
  const client = createTasksClient({ apiUrl, apiKey })
  return client.trigger<{ rows: number[] }>("report.summary", { rows })
}
```

| Option | Purpose | Global environment variable or default |
| --- | --- | --- |
| `apiUrl` | Control plane root URL | `TASK_PLATFORM_API_URL` |
| `apiKey` | Server key for the project and environment | `TASK_PLATFORM_API_KEY` |
| `preferredReleaseId` | Select a release by ID | `TASK_PLATFORM_RELEASE_ID` |
| `taskContentHash` | Task content hash, 64 lowercase hexadecimal characters | `TASK_PLATFORM_CONTENT_HASH` |
| `defaultReleaseMode` | Default release selection policy | `strict-with-grace` |
| `fetchImpl` | Custom fetch implementation for testing or instrumentation | `globalThis.fetch` |

`createTasksClient` requires explicit `apiUrl` and `apiKey` values. Inside a parent task, use `tasks.trigger` or the task handle's `.trigger` so the executor can supply the current attempt credentials and parent run ID. A [workflow](./workflows) uses the same server trigger API. Inside it use `await ctx.run(child, input)` to wait for a child and release the parent's slot.

## Trigger options

All fields are optional. `tasks.trigger(id, input, options)` and `client.trigger(id, input, options)` accept the same third argument. Task handles use `.trigger(input, options)`.

| Field | Type and constraints |
| --- | --- |
| `idempotencyKey` | 1–256 characters. Omit to generate a new key for each request |
| `idempotencyKeyTTL` | Duration string or seconds, rounded up to whole seconds. Default 7 days |
| `idempotencyKeyTtlSec` | Integer from 1 to 31536000 seconds. Takes precedence over `idempotencyKeyTTL` |
| `delay` | Nonnegative seconds, a duration string, an ISO timestamp, or a `Date` |
| `runAt` | Absolute time as a `Date` or an ISO timestamp ending in `Z` |
| `delaySec` | Legacy field, integer from 0 to 31536000 seconds |
| `concurrencyKey` | 1–256 characters. Used with the task's per-key limit |
| `queue` | A queue name or an object with `name`. Only the name is sent, 1–128 characters |
| `tags` | Up to 16 tags, each 1–64 characters |
| `parentRunId` | Link an existing run. Inside a task the current attempt determines the parent |
| `releaseMode` | `strict-with-grace`, `strict`, or `latest` |
| `releaseWaitTimeoutSec` | Time to wait for release readiness, 5–600 seconds, default 120 |
| `poolOverride` | Pool for this run, such as `cloudflare` or an authorized self-hosted pool |
| `issuePublicReadToken` | Pass `{}` for a read-only token scoped to this run. `ttlSec` accepts 30–86400 seconds and defaults to 900 |

Choose one time field per request. `triggerAndWait` also accepts `pollTimeoutSec`, `maxWaitMs`, and `signal`. See [waiting for a result](./runs).

## Select a release

`latest` uses the current environment default. Other modes first check `preferredReleaseId`. An explicit ID that does not exist returns 404. With no ID, the control plane looks up `taskContentHash` and falls back to the environment default if no hash matches. Use an explicit ID when you must pin a particular version.

If the selected release is still building or verifying, `strict` returns 409 immediately. `strict-with-grace` accepts the request with status `waiting_release`. The run fails if the wait expires. Once created, a run keeps its release across retries.

## Read the response and handle errors

On a `TriggerHandle`, `id` and `runId` are identical. `releaseId` identifies the selected release, and `status` is a snapshot at submission. `deduplicated: true` means the request matched an existing run. When requested, `publicAccessToken` grants read access to that run's details, logs, and artifacts. Treat it as a short-lived credential.

The SDK throws `TaskApiError` for a non-2xx response. Read `status`, `body` and the optional `code` from the error. The message also contains the response body, so redact it before logging. Use `runs.wait` or `runs.retrieve` to check for execution failures after submission.

| HTTP status | What to check |
| --- | --- |
| 400 | Check field types, delay format, and length limits |
| 401 / 403 | Check credentials, target environment, and pool permissions |
| 404 | Check for `RELEASE_NOT_FOUND` or `TASK_NOT_IN_RELEASE` and inspect the release manifest |
| 409 | `IDEMPOTENCY_CONFLICT` means the key matches a different task or input. `RELEASE_NOT_READY` means the release is still pending |
| 410 / 422 | The selected release was retired or failed to build. Select an available version |

A request can be accepted before the connection drops. Retry with the same [idempotency key and input](./queues) to avoid creating a second run.
