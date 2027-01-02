# Trigger tasks

Trigger a task from your server whenever you want Cloudflare to handle work in the background. `tasks.trigger(...)` returns a `runId` as soon as the job is accepted—usually in a few milliseconds—so your web request finishes right away.

## 1. Install and configure the SDK

In any Node.js 20+ or TypeScript backend (Next.js, Hono, Express, Remix, Astro, Cloudflare Workers), install `@flaretask/sdk`:

```sh
npm install @flaretask/sdk
```

Set the two environment variables from your deployment (`npm run env` inside your task project prints both):

```dotenv
TASK_PLATFORM_API_URL=https://api.example.com
TASK_PLATFORM_API_KEY=your_project_key
```

The default `tasks` and `runs` imports read those two variables automatically—no boilerplate client setup required!

## 2. Trigger a task from server code

### Trigger by string ID *(works even when tasks live in another repo)*

```ts
import { tasks } from "@flaretask/sdk"

export async function queueWelcomeEmail(userId: string, email: string, name: string) {
  const handle = await tasks.trigger(
    "email.welcome",
    { to: email, name },
    {
      idempotencyKey: `welcome:${userId}`,
      tags: ["onboarding", `user:${userId}`],
    },
  )

  return { runId: handle.runId, reusedExisting: handle.deduplicated }
}
```

### Trigger with shared TypeScript types *(same repo)*

If your server code lives in the same repository as `workers/`:
- Use a type-only import (`import type { sendWelcomeEmail } from "./workers/email"`) with `tasks.trigger<typeof sendWelcomeEmail>("email.welcome", input)` so your server bundle stays tiny.
- Or, if you already imported the task object itself (for example inside another background task), call `await sendWelcomeEmail.trigger(input)` directly—which also evaluates `concurrency.key(input)` for you automatically!

## 3. Common trigger options

All third-argument options are optional:

```ts
await tasks.trigger("report.summary", { rows: [10, 20] }, {
  delay: "15m",                         // Wait 15 minutes before starting
  idempotencyKey: "report:order-42",    // Prevent duplicate submissions
  idempotencyKeyTTL: "24h",             // Remember this key for 24 hours
  tags: ["monthly", "customer:acme"],   // Filter easily in the Dashboard
})
```

| Option | When to use it & format |
| --- | --- |
| `delay` | Start after a delay: `"30s"`, `"15m"`, `"24h"`, `"7d"`, seconds, or a future `Date` |
| `runAt` | Start at an exact timestamp (`Date` or UTC ISO string ending in `Z`). Pick either `delay` or `runAt` |
| `idempotencyKey` | `1–256` chars. Repeating a trigger with the same key and identical input returns the existing `runId` (`deduplicated: true`) instead of starting a duplicate job |
| `idempotencyKeyTTL` | How long to remember `idempotencyKey` (default `"7d"`, up to `"365d"`) |
| `tags` | Up to `16` string labels (`1–64` chars each) for searching in the Dashboard or `runs.list` |
| `concurrencyKey` | Isolate per-customer concurrency limits (e.g. `"workspace:42"`). See [Concurrency & delays](./queues) |
| `queue` | Override the task’s default queue by name |
| `poolOverride` | Route this specific run to `"cloudflare"` or a [self-hosted pool](./runners) |
| `issuePublicReadToken` | Pass `{}` (or `{ ttlSec: 900 }`) to get back `handle.publicAccessToken`—a read-only token scoped strictly to this single run |

## 4. Handle submission errors

`tasks.trigger` resolves as soon as FlareTask records the run. If the HTTP request itself is rejected (for example, a missing API key or typo in the task ID), the SDK throws `TaskApiError` with `.status`, `.code` and `.body`:

| HTTP status | Common cause |
| --- | --- |
| `400` | Invalid option format (such as malformed `delay` or tag over 64 characters) |
| `401` / `403` | `TASK_PLATFORM_API_KEY` is missing, invalid or unauthorized for the target pool |
| `404` | `TASK_NOT_IN_RELEASE` (did you run `npm run deploy` after adding the task?) or unknown `preferredReleaseId` |
| `409` | `IDEMPOTENCY_CONFLICT`—you reused an `idempotencyKey` with different input JSON or a different task ID |

*(Note: Errors thrown **inside** your task’s `run()` function happen asynchronously after `trigger` returns—inspect those with [`runs.retrieve` or `runs.wait`](./runs) or in the [Dashboard](./dashboard).)*

> [!DETAILS] Advanced: custom clients (`createTasksClient`), Cloudflare Workers & release pinning
> If your server runs in an environment without `process.env` (like a Cloudflare Worker using `env` bindings) or connects to multiple FlareTask projects from one process, create an isolated client with `createTasksClient`:
>
> ```ts
> import { createTasksClient } from "@flaretask/sdk"
>
> export function triggerForTenant(env: { API_URL: string; API_KEY: string }) {
>   const client = createTasksClient({
>     apiUrl: env.API_URL,
>     apiKey: env.API_KEY,
>   })
>   return client.trigger("report.summary", { rows: [2, 3] })
> }
> ```
>
> You can also call `configure({ apiUrl, apiKey })` once at process startup. By default, new runs execute against your environment’s active default release; to pin a client to a specific release during blue/green rollouts, pass `preferredReleaseId` (or `TASK_PLATFORM_RELEASE_ID`)—see [Releases, CI & rollbacks](./deployment).
