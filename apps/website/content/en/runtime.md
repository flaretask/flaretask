# Logs, files & retries

Every task `run(input, ctx)` receives an execution context `ctx` for writing structured live logs, uploading generated files (PDFs, CSVs, images), reacting to cancellation, and controlling automatic retries.

## 1. Stream live logs & upload files (`ctx`)

```ts
import { logger, task } from "@flaretask/sdk"

export const exportCsv = task({
  id: "report.export-csv",
  async run({ rows }: { rows: number[] }, ctx) {
    ctx.logger.info("Building CSV file", { count: rows.length, attempt: ctx.attemptNumber })

    // Pass ctx.signal to fetch() or long loops so cancelling in the Dashboard stops work cleanly
    ctx.signal.throwIfAborted()

    const csv = "index,value\n" + rows.map((v, i) => `${i + 1},${v}`).join("\n")
    const file = await ctx.artifacts.upload("report.csv", csv, {
      contentType: "text/csv",
    })

    // The top-level `logger` helper also tags logs with the current run automatically!
    logger.info("Uploaded CSV artifact", { fileId: file.id, bytes: file.sizeBytes })
    return { fileId: file.id, sizeBytes: file.sizeBytes }
  },
})
```

### What’s on `ctx`

| Property / method | What it does |
| --- | --- |
| `ctx.logger` | `.info()`, `.warn()`, `.error()`, `.debug(msg, meta?)` — streamed live to the Dashboard every **~2.5 seconds** (up to **5,000 lines** per attempt) |
| `ctx.artifacts.upload(name, data, opts?)` | Saves a `string`, `Buffer` or `Uint8Array` to R2 so you can download it in the Dashboard’s **Artifacts** tab (or via API) |
| `ctx.signal` | Standard `AbortSignal`—aborts automatically when a run times out or someone clicks **Cancel** |
| `ctx.step.run(key, fn)` | Saves a checkpoint JSON result (even large `>128 KiB` results, automatically offloaded to R2) so retries skip already-completed steps |
| `ctx.runId` | Stable ID for this run across all retry attempts |
| `ctx.attemptNumber`, `ctx.maxAttempts` | Current `1`-based attempt number (e.g. `1`, `2`, `3`) and configured limit |
| `ctx.idempotencyKey` | Business idempotency key passed at trigger time (or auto-generated) |

## 2. How automatic retries work (and how to stop early)

By default, if your `run()` function throws an error or a container disconnects, FlareTask **automatically retries up to 3 total attempts** (initial run + 2 retries) with exponential backoff (~2s, then ~4s).

When an error is **permanent**—such as an invalid email address, missing API key or 404 resource—throw **`AbortTaskRunError`** so FlareTask fails fast without wasting retries:

```ts
import { AbortTaskRunError, task } from "@flaretask/sdk"

export const syncCustomer = task({
  id: "customer.sync",
  retry: {
    maxAttempts: 4,
    initialDelayMs: 2000,
    factor: 2,
  },
  async run({ customerId }: { customerId: string }) {
    const res = await fetch(`https://api.example.com/customers/${customerId}`)

    if (res.status === 404) {
      // Permanent problem -> fail immediately, no retries
      throw new AbortTaskRunError(`Customer ${customerId} does not exist`, {
        code: "CUSTOMER_NOT_FOUND",
      })
    }
    if (!res.ok) {
      // Temporary 429 or 5xx -> throw normal Error to retry automatically!
      throw new Error(`Upstream API returned ${res.status}`)
    }

    return await res.json()
  },
})
```

### Task `retry` options

| Field | Default & allowed range |
| --- | --- |
| `maxAttempts` | Default `3` (1 initial run + 2 retries), range `1–20`. Set `1` to disable retries |
| `backoff` | `"exponential"` *(default)* or `"fixed"` |
| `initialDelayMs` | Default `2000` (2 seconds), range `200–300,000` ms |
| `factor` | Exponential multiplier, default `2`, range `1–10` |
| `maxDelayMs` | Cap on backoff delay, default `120,000` (2 minutes), range `500–3,600,000` ms |
| `randomize` | Default `true` (adds slight random jitter so simultaneous retries don't stampede an API) |

## 3. Retry a single flaky fetch in-place (`retry.onThrow`)

Don’t want to restart the entire task from line 1 just because one quick HTTP fetch blipped? Wrap that single call in `retry.onThrow` (or pause briefly with `wait.for`):

```ts
import { AbortTaskRunError, retry, wait } from "@flaretask/sdk"

export async function fetchJsonWithRetry(url: string, signal: AbortSignal) {
  await wait.for({ milliseconds: 200, signal })
  return retry.onThrow(
    async () => {
      const res = await fetch(url, { signal })
      if (res.status === 404) throw new AbortTaskRunError("Resource missing")
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    },
    { maxAttempts: 3, minTimeoutInMs: 500, maxTimeoutInMs: 3000, signal },
  )
}
```

> [!TIP] `wait.for` vs `ctx.sleep`
> `wait.for({ seconds: 5 })` pauses inside the running Node.js process (great for sub-second or few-second rate-limit spacing). To sleep for **minutes, hours or days** without keeping a container running, use `await ctx.sleep("2h")` inside a [`workflow()`](./workflows)!

## 4. Lifecycle hooks & custom `retryAt`

Need to respect an API’s `Retry-After` header or send a Slack alert only when the final attempt gives up? Add lifecycle hooks to your task:

```ts
import { logger, task } from "@flaretask/sdk"

class RateLimitError extends Error {
  constructor(public retryAfterSec: number) {
    super(`Rate limited for ${retryAfterSec}s`)
  }
}

export const importCatalog = task({
  id: "catalog.import",
  retry: { maxAttempts: 4 },
  async run(_input: Record<string, never>) {
    // Throw RateLimitError(60) when upstream sends Retry-After: 60
    return { imported: true }
  },
  catchError({ error }) {
    if (error instanceof RateLimitError) {
      return { retryAt: new Date(Date.now() + error.retryAfterSec * 1000) }
    }
    if (error instanceof SyntaxError) {
      return { skipRetrying: true }
    }
  },
  onFailure({ ctx, error }) {
    // Runs only when a non-retryable error happens or the final attempt fails
    logger.error("Catalog import permanently failed", { runId: ctx.runId, StringError: String(error) })
  },
})
```

- **`catchError`**: Return `{ skipRetrying: true }` to stop immediately, or `{ retryAt: Date }` to schedule the next retry at an exact timestamp.
- **`onStartAttempt` / `onSuccess` / `onFailure`**: Useful for metrics and final failure alerts (`onFailure` fires once retries are exhausted).
