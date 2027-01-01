# Next.js Server Actions

Submit `report.summary` from a Server Action and return its run ID while the report is being prepared. A type-only import lets TypeScript check the payload without loading the task implementation in the request handler.

## Prepare the project

Install the [server SDK](./trigger) and Zod in the Next.js application. The report example imports Zod to validate its input.

```sh
npm install @flaretask/sdk zod@4
```

Create `workers/report.ts` with the [summary task](./tasks) and publish it to the target environment. Set `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` in the Next.js server environment. Keep both variables server-side and never use a `NEXT_PUBLIC_` prefix for the key. If you deployed from the starter, also set `TASK_PLATFORM_RELEASE_ID` to the remote release ID saved in `.flaretask/release.json`.

This example uses your application's data access layer in `lib/reports.ts`. Provide two functions before wiring the action into a page.

| Function | Application responsibility |
| --- | --- |
| `loadReportForCurrentUser(reportId)` | Authenticate the current user, verify access, and return `null` or a report with a globally unique string `id`, numeric `revision`, `rows: number[]` and optional `runId` for that revision |
| `saveReportRun(id, revision, runId)` | Recheck access and attach the run ID to that exact revision. Accept repeated saves of the same mapping |

Use a new revision whenever the input changes. If report IDs are unique only within a tenant, include a trusted tenant ID in the idempotency key.

## Submit in a Server Action

Save the following in `app/actions.ts`. The client supplies a report ID. The server obtains the rows from the authorized record and chooses the task, tags and idempotency key.

```ts
"use server"

import { tasks } from "@flaretask/sdk"
import type { summary } from "../workers/report"
import { loadReportForCurrentUser, saveReportRun } from "../lib/reports"

export async function requestSummary(reportId: string) {
  if (typeof reportId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(reportId)) {
    throw new Error("Invalid report ID")
  }

  const report = await loadReportForCurrentUser(reportId)
  if (!report) throw new Error("Report unavailable")
  if (!report.rows.length || !report.rows.every(Number.isFinite)) {
    throw new Error("Report requires numeric rows")
  }

  const run = await tasks.trigger<typeof summary>(
    "report.summary",
    { rows: report.rows },
    {
      idempotencyKey: "report.summary:" + report.id + ":" + report.revision,
      idempotencyKeyTTL: "24h",
      tags: ["report"],
    },
  )

  await saveReportRun(report.id, report.revision, run.runId)
  return { runId: run.runId, status: run.status }
}
```

For rows `[2, 3]`, omitting `decimals` lets the task use its default of 2. The result is `{ count: 2, mean: "2.50" }`. The generic checks the input type at compile time. The string `"report.summary"` still has to match the published ID.

If the network drops after submission or saving the mapping fails, retry the action with the same report revision and identical rows. Within the 24-hour window, the idempotency key lets the server recover the existing run ID. Keep error details in server logs and return a safe message to the browser.

## Check progress from the server

In a server-only helper, resolve the run ID from the authorized report each time. This prevents callers from using a project API key indirectly to read arbitrary run IDs.

```ts
import { runs } from "@flaretask/sdk"
import { loadReportForCurrentUser } from "../lib/reports"

export async function getSummaryStatus(reportId: string) {
  const report = await loadReportForCurrentUser(reportId)
  if (!report?.runId) return null

  const run = await runs.retrieve(report.runId)
  if (run.taskId !== "report.summary") return null
  return { status: run.status, attempts: run.attemptCount }
}
```

Use the returned status in a Server Component or an authenticated route. On success, inspect `run.output` and return only the fields intended for that viewer. See [Manage runs](./runs) for inline and R2 outputs.

## Keep request context in Next.js

Read cookies and headers in the web application. Pass only the data the task needs. Avoid importing `next/headers`, `next/cookies`, `next/navigation` or `next/cache` from task files or shared modules used by tasks.

A run-scoped [read token](./http) can give an authorized viewer direct access to a run, including logs and artifacts. Use the server helper above when callers should see only progress. Never pass the project API key, the user's session cookie or a secret-bearing task payload to the browser.
