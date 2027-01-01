# `@flaretask/sdk`

TypeScript SDK for FlareTask background tasks. See the [developer guides](https://flaretask.dev/docs) or [中文文档](https://flaretask.dev/zh/docs).

## Installation

Use Node.js 24 (minimum 22.19.0) and npm. For a new project, follow the [quickstart](https://flaretask.dev/docs/quickstart).

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

The starter includes the SDK and a local runtime. It needs no credentials. In an **existing application**, install the SDK on the server. The examples here also use Zod and the [full CLI](https://www.npmjs.com/package/@flaretask/cli).

```sh
npm install @flaretask/sdk zod
npm install --save-dev @flaretask/cli
```

For a remote control plane, set the following server environment variables or call `configure({ apiUrl, apiKey })`. Keep the key out of client code.

```bash
TASK_PLATFORM_API_URL=https://your-control-plane.workers.dev
TASK_PLATFORM_API_KEY=tp_live_...
```

---

## 1. Project Configuration (`task.config.ts`)

```ts
import { defineConfig } from "@flaretask/sdk";

export default defineConfig({
  project: "my-app",
  dirs: ["./src/trigger"],          // Task directories (test files *.test.ts are ignored)
  runtime: "node22-slim",
  machine: "basic",
  maxDuration: "1h",                // Seconds or human duration ("30m", "3d")
  retries: {
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1_000,
      maxTimeoutInMs: 30_000,
      factor: 2,
      randomize: true,
    },
  },
});
```

---

## 2. Named Concurrency Queues & Validated Tasks (`queue`, `schemaTask`, `task`)

```ts
import { z } from "zod";
import { AbortTaskRunError, logger, queue, retry, schemaTask, wait } from "@flaretask/sdk";

export const screenshotsQueue = queue({
  name: "screenshots",
  concurrencyLimit: 1,
});

export const takeScreenshot = schemaTask({
  id: "take-screenshot",
  queue: screenshotsQueue,
  machine: "standard-1",
  maxDuration: "10m",
  schema: z.object({
    url: z.string().url(),
    width: z.number().int().default(1280),
  }),
  async onStartAttempt({ payload, ctx }) {
    logger.info("Starting attempt", { url: payload.url, attempt: ctx.attemptNumber });
  },
  async catchError({ error }) {
    if (error instanceof Error && error.message.includes("404")) {
      return { skipRetrying: true };
    }
  },
  async onFailure({ payload, error }) {
    logger.error("Screenshot permanently failed", { url: payload.url, error: String(error) });
  },
  async run(payload, ctx) {
    if (payload.url.includes("blocked.invalid")) {
      throw new AbortTaskRunError("Blocked domain");
    }

    const html = await retry.onThrow(
      async () => {
        const res = await fetch(payload.url, { signal: ctx.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      },
      { maxAttempts: 3, minTimeoutInMs: 500 }
    );

    await wait.for({ seconds: 1 });
    return { url: payload.url, bytes: html.length, width: payload.width };
  },
});
```

---

## 3. Durable workflows

Use `workflow()` when a run needs to wait for another task, a person, or a deadline. Export the workflow alongside your tasks and publish them together. The same CLI discovers both. FlareTask stores checkpoints and waits in its Durable Objects scheduler. A waiting workflow releases its runner and queue slot.

```ts
import { workflow, WorkflowEventTimeoutError } from "@flaretask/sdk";
import { z } from "zod";
import { takeScreenshot } from "./screenshot";

export const review = workflow({
  id: "website.review",
  schema: z.object({ url: z.string().url() }),
  async run({ url }, ctx) {
    const shot = await ctx.run(takeScreenshot, { url });
    const preparedAt = await ctx.step("prepared-at", () => new Date().toISOString());
    try {
      const approved = await ctx.waitForApproval("publish", { timeout: "3d" });
      if (!approved) return { status: "rejected" };
      await ctx.sleep("15m");
      return { status: "approved", preparedAt, bytes: shot.bytes };
    } catch (error) {
      if (error instanceof WorkflowEventTimeoutError) return { status: "expired" };
      throw error;
    }
  },
});
```

On your server, start a run with `await review.trigger({ url })`. When presenting the decision to an authorized reviewer, read `(await runs.retrieve(runId)).waitingFor`. Save the pending approval's `key` with the review request. Reuse that same key on delivery, even if the workflow has moved on.

```ts
import { runs } from "@flaretask/sdk";

export async function deliverDecision(
  runId: string, waitKey: string, approved: boolean, decisionId: string
) {
  return runs.sendEvent(runId, "publish", approved, {
    idempotencyKey: decisionId,
    waitKey,
  });
}
```

Use a unique delivery ID for each new decision. Retrying the same ID and payload returns `deduplicated: true`. A stale wait key or a new event on a finished run returns `accepted: false`. Omitting `waitKey` lets a callback arrive before the workflow starts waiting. Matching events are consumed in arrival order.

| Inside `run` | Behavior |
| --- | --- |
| `await ctx.step("name", fn)` | Saves a successful small JSON result for later retries and resumes. `ctx.step.run("name", fn)` is equivalent. |
| `await ctx.run(child, input)` | Submits a child from the same release, waits without holding a slot and returns its typed output. A failed or cancelled child raises `WorkflowChildError`. |
| `await ctx.sleep("1h30m")` | Suspends for a relative duration. Numeric durations are seconds. |
| `await ctx.sleepUntil(date)` | Waits until a fixed `Date`. A past deadline returns immediately. |
| `await ctx.waitForEvent<T>("uploaded", { timeout: "1h" })` | Receives a JSON value sent via `runs.sendEvent`. The type parameter is a compile-time hint. Validate external data before using it. |
| `await ctx.waitForApproval("publish")` | Accepts only a boolean. Rejection resolves to `false`. Both event helpers throw `WorkflowEventTimeoutError` on timeout and wait indefinitely when no deadline is provided. |

**Replay rules.** Each resume starts `run` at the beginning. Keep the order of waits deterministic and await operations one at a time. Give each step a unique, stable name and put external writes and non-deterministic reads inside steps. Use a downstream idempotency key such as `${ctx.runId}:email` in case an external service succeeds just before a checkpoint fails. Store large results as artifact references. Nested waits and parallel workflow operations are rejected. Use `ctx.run` inside workflows, where `triggerAndWait` is blocked to prevent deadlocks.

### Waiting inside an ordinary task (`triggerAndWait`)

A waiting parent occupies its slot. Reserve capacity for its children and avoid waiting on the same single-slot queue.

Works inside deeply nested helper functions without manually threading `ctx` — scoped attempt auth and `parentRunId` lineage propagate automatically via `AsyncLocalStorage`:

```ts
import { schemaTask } from "@flaretask/sdk";
import { z } from "zod";
import { takeScreenshot } from "./screenshot";

export const analyzeWebsite = schemaTask({
  id: "analyze-website",
  schema: z.object({ url: z.string().url() }),
  async run({ url }) {
    const shot = await takeScreenshot.triggerAndWait({ url });
    if (!shot.ok) {
      throw new Error(`Screenshot failed: ${shot.error.message}`);
    }
    return { url, screenshotBytes: shot.output.bytes };
  },
});
```

---

## 4. Timezone-Aware Cron Schedules (`schedules.task`)

```ts
import { schedules } from "@flaretask/sdk";

export const dailyMorningDigest = schedules.task({
  id: "daily-morning-digest",
  cron: { pattern: "0 9 * * *", timezone: "Asia/Shanghai" },
  async run(payload) {
    return { firedAt: payload.scheduledAt, tz: payload.timezone };
  },
});
```

---

## 5. Triggering from Next.js Server Actions (Zero Worker Code Imported!)

Use TypeScript `import type` with `tasks.trigger<typeof myTask>(...)` so worker code and native dependencies never enter your Next.js web bundle:

```ts
"use server";

import { runs, tasks } from "@flaretask/sdk";
import type { analyzeWebsite } from "@/src/trigger/analyze";

export async function submitWebsite(url: string) {
  const handle = await tasks.trigger<typeof analyzeWebsite>(
    "analyze-website",
    { url },
    {
      idempotencyKey: `analyze:${url}`,
      idempotencyKeyTTL: "10m",
      delay: "25s",
      tags: ["submission"],
    }
  );
  return { runId: handle.id };
}

export async function listScheduledEmails() {
  const upcoming = [];
  for await (const run of runs.list({ status: ["DELAYED"], tag: "email", limit: 50 })) {
    upcoming.push({ id: run.id, task: run.taskIdentifier, delayedUntil: run.delayedUntil });
  }
  return upcoming;
}
```

---

## 6. CLI Commands

Run these in a task project with the full CLI installed. The CLI discovers exports in `workers/` or `src/trigger/` by default. For remote deployment, also set `TASK_PLATFORM_PROJECT_ID` and `TASK_PLATFORM_ENV`. A newly created release becomes the default. See [deployment and rollback](https://flaretask.dev/docs/deployment).

```bash
# Validate tasks, detect forbidden Next.js request imports, compute taskContentHash
npm exec --offline -- flaretask scan

# Build two-layer codeBundle + depsBundle (including build.external packages) & smoke-verify
npm exec --offline -- flaretask build

# Deploy, reusing a matching ready release
npm exec --offline -- flaretask deploy

# Start the local runtime in a generated starter, or join a dev pool in other projects
npm exec --offline -- flaretask dev

# Preview secret changes without writing them
npm exec --offline -- flaretask secrets sync --env-file .env.tasks --pools cloudflare --dry-run
```
