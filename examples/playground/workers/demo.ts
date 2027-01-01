import { queue, schemaTask } from "@flaretask/sdk"
import { z } from "zod"

const shared = {
  pool: "cloudflare",
  queue: queue({ name: "playground", concurrencyLimit: 1 }),
  maxDuration: "10s",
  retry: { maxAttempts: 1 },
} as const

export const summary = schemaTask({
  ...shared,
  id: "report.summary",
  schema: z.strictObject({
    rows: z.array(z.number().min(-1e6).max(1e6)).min(1).max(20),
  }),
  async run({ rows }) {
    const sum = rows.reduce((total, n) => total + n, 0)
    const mean = (sum / rows.length).toFixed(2)
    console.log(`Averaged ${rows.length} rows`)
    return { count: rows.length, mean }
  },
})

export const digest = schemaTask({
  ...shared,
  id: "daily.digest",
  schema: z.strictObject({ scheduledAt: z.iso.datetime() }),
  async run({ scheduledAt }) {
    const date = scheduledAt.slice(0, 10)
    const sample = [12, 8, 22]
    const total = sample.reduce((sum, n) => sum + n, 0)
    console.log(`Prepared digest for ${date} UTC`)
    return { date, items: sample.length, total }
  },
})

export const sync = schemaTask({
  ...shared,
  id: "catalog.sync",
  schema: z.strictObject({}),
  retry: {
    maxAttempts: 2,
    backoff: "fixed",
    initialDelayMs: 1000,
    randomize: false,
  },
  async run(_, { attemptNumber }) {
    if (attemptNumber === 1) {
      console.log("Attempt 1 failed with Busy")
      throw new Error("Busy")
    }
    const products = ["desk", "lamp", "chair", "lamp"]
    const synced = new Set(products).size
    console.log(`Synced ${synced} items on retry`)
    return { synced, attempts: attemptNumber }
  },
})
