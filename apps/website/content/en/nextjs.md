# Next.js full-stack guide

Let’s connect a Next.js App Router page to FlareTask end-to-end: click a button, trigger a background job in a Server Action, poll its progress without freezing the page, and display the finished result.

## 1. Choose where your `workers/` folder lives

You can use either project structure—the Next.js page and Server Action code below work with both:

### Option A: Keep your separate `my-jobs` folder *(fastest if you just deployed)*

If you already deployed `report.summary` from `my-jobs` in [Deploy to Cloudflare](./deploy):
1. In your **Next.js project**, install only the client SDK:

```sh
npm install @flaretask/sdk
```

2. Run `npm run env` inside `my-jobs` and paste `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` into your Next.js `.env.local` (and Vercel’s Environment Variables when deploying).

### Option B: Put `workers/` directly inside your Next.js repo *(single repo + shared types)*

Prefer keeping your website and background jobs in one Git repository?
1. Inside your **Next.js project** (using Node.js 24 locally for the CLI), install the SDK, Zod and CLI:

```sh
npm install @flaretask/sdk zod
npm install --save-dev @flaretask/cli
```

> [!TIP] Already using Zod 3, pnpm, or seeing an `npm audit` warning?
> - `@flaretask/sdk` works with both **Zod 3** and **Zod 4**—keep whatever `zod` version your Next.js app already uses (listing `zod` explicitly ensures pnpm and Yarn PnP resolve `import { z } from "zod"` in `workers/`).
> - If `npm audit` flags a transitive `ws` advisory from Cloudflare’s Miniflare/Wrangler dev tools, add `"overrides": { "ws": "8.23.4" }` to your `package.json` and re-run `npm install` (avoid `npm audit fix --force`, which can downgrade `@flaretask/cli`).

2. Create `workers/report.ts` at the root of your Next.js repo:

```ts
import { schemaTask } from "@flaretask/sdk"
import { z } from "zod"

export const summary = schemaTask({
  id: "report.summary",
  schema: z.object({
    rows: z.array(z.number().finite()).min(1),
  }),
  async run({ rows }, ctx) {
    ctx.logger.info("Calculating report", { count: rows.length })
    const sum = rows.reduce((acc, n) => acc + n, 0)
    return { count: rows.length, mean: (sum / rows.length).toFixed(2) }
  },
})
```

3. Start the **local FlareTask dev server** right inside your Next.js repo—no Cloudflare account or cloud deploy needed while developing locally:

```sh
npx flaretask dev --write-env .env.local
```

This starts an embedded local scheduler + Dashboard on `http://127.0.0.1:8787`, writes your local `TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY` into `.env.local`, and hot-reloads `workers/` whenever you save (without accidentally triggering tasks on save). You can also run `npx flaretask runs list` or `npx flaretask logs <runId>` in another terminal—the CLI automatically detects your running dev server and `.env.local`.

When you are ready to ship to Cloudflare later, deploy and export your production credentials:

```sh
npx flaretask deploy
npx flaretask env --write .env.production.local
```

*(Tip: add `"tasks:dev": "flaretask dev --write-env .env.local"`, `"tasks:deploy": "flaretask deploy"` and `"tasks:dashboard": "flaretask dashboard"` to your Next.js `package.json` scripts for convenience!)*

## 2. Create the Server Actions (`app/actions.ts`)

Create `app/actions.ts` in your Next.js project. One action starts the background job and returns `runId` immediately; the second checks whether it finished (using `runs.retrieveOutput`, which handles both small inline results and large >128 KB R2 outputs automatically):

```ts
"use server"

import { runs, tasks } from "@flaretask/sdk"

export async function startReportAction() {
  const handle = await tasks.trigger("report.summary", {
    rows: [12, 24, 48],
  })
  return { runId: handle.runId }
}

export async function getReportStatusAction(runId: string) {
  const { status, output, error } = await runs.retrieveOutput<{
    count: number
    mean: string
  }>(runId)

  return {
    status,
    output,
    error: error?.message ?? null,
  }
}
```

> [!TIP] Want end-to-end TypeScript autocomplete?
> If `workers/report.ts` is inside the same repo (Option B), add `import type { summary } from "../workers/report"` (a `type`-only import never bundles worker code into your Next.js server route!) and call `tasks.trigger<typeof summary>("report.summary", { rows: [12, 24, 48] })`.

## 3. Build the interactive button (`app/report-demo.tsx`)

Create a Client Component that starts the task on click and checks progress every 1.5 seconds until it finishes:

```tsx
"use client"

import { useEffect, useState } from "react"
import { getReportStatusAction, startReportAction } from "./actions"

export function ReportDemo() {
  const [runId, setRunId] = useState<string | null>(null)
  const [status, setStatus] = useState<string>("idle")
  const [mean, setMean] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function handleStart() {
    setStatus("starting")
    setMean(null)
    setError(null)
    const res = await startReportAction()
    setRunId(res.runId)
    setStatus("queued")
  }

  useEffect(() => {
    if (!runId || ["succeeded", "failed", "cancelled"].includes(status)) return

    const timer = setInterval(async () => {
      const next = await getReportStatusAction(runId)
      setStatus(next.status)
      if (next.output) setMean(next.output.mean)
      if (next.error) setError(next.error)
    }, 1500)

    return () => clearInterval(timer)
  }, [runId, status])

  const busy = ["starting", "queued", "leased", "running", "retry_wait"].includes(status)

  return (
    <div style={{ padding: 24, border: "1px solid #333", borderRadius: 12 }}>
      <button onClick={handleStart} disabled={busy}>
        {busy ? "Running on Cloudflare…" : "Generate report"}
      </button>
      {runId && <p>Run ID: <code>{runId}</code> (Status: {status})</p>}
      {mean && <p>Done! Average: <strong>{mean}</strong></p>}
      {error && <p>Failed: {error}</p>}
    </div>
  )
}
```

Render `<ReportDemo />` inside `app/page.tsx`, run `npm run dev` in your Next.js app, and click **Generate report**—you’ll watch it move from `queued` → `running` → `succeeded` (`Average: 28.00`)!

## 4. Three golden rules for Next.js projects

1. **Never prefix `TASK_PLATFORM_API_KEY` with `NEXT_PUBLIC_`.** Keep it strictly in server-only environment variables.
2. **Don’t import `next/headers`, `next/cookies` or `next/cache` inside `workers/`.** Your background task runs inside a Cloudflare Container long after the HTTP request is over—read cookies or the logged-in user inside your Server Action first, then pass plain values (`userId`, `reportId`) into `tasks.trigger(...)`.
3. **Save `runId` in your database for real users.** In production, store `runId` on your database row (e.g. `reports.runId`) so users can refresh the page without losing progress—and so your status check verifies that the logged-in user actually owns that report!

> [!DETAILS] Production pattern: database ownership check + duplicate-click protection
> Once you wire up Prisma, Drizzle or Supabase, look up the user’s record on the server instead of trusting raw IDs from the browser, and pass an `idempotencyKey` so double-clicking **Generate** never starts two identical jobs:
>
> ```ts
> "use server"
>
> import { runs, tasks } from "@flaretask/sdk"
> import type { summary } from "../workers/report"
>
> export async function triggerUserReport(userId: string, reportId: string, rows: number[]) {
>   const handle = await tasks.trigger<typeof summary>(
>     "report.summary",
>     { rows },
>     {
>       idempotencyKey: `report:${userId}:${reportId}`,
>       idempotencyKeyTTL: "24h",
>     },
>   )
>   // Save handle.runId alongside reportId + userId in your database here
>   return { runId: handle.runId }
> }
>
> export async function getUserReportStatus(ownedRunId: string) {
>   // Look up ownedRunId from the logged-in user's database row first!
>   const { status, output } = await runs.retrieveOutput(ownedRunId)
>   return { status, output }
> }
> ```
