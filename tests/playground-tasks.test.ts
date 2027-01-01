import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { createTasksClient } from "@flaretask/sdk"
import type { LogEntry } from "@flaretask/protocol"
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js"
import { deployProjectRelease } from "../packages/cli/src/deployer.js"
import { digest, summary, sync } from "../examples/playground/workers/demo.js"
import { startLocalControlPlane, type LocalControlPlaneHarness } from "./helpers/local-miniflare.js"

it("accepts bounded playground input and rejects extra fields", () => {
  expect(summary.schema.safeParse({ rows: Array(20).fill(-1e6) }).success).toBe(true)
  expect(summary.schema.safeParse({ rows: [1e6, 0, -0.25] }).success).toBe(true)
  for (const rows of [[], Array(21).fill(0), [Infinity], [NaN], [1e6 + 1], [-1e6 - 1], ["2"], [null]]) {
    expect(summary.schema.safeParse({ rows }).success).toBe(false)
  }
  expect(summary.schema.safeParse({ rows: [2, 3], decimals: 4 }).success).toBe(false)
  expect(digest.schema.safeParse({ scheduledAt: "not a date" }).success).toBe(false)
  expect(sync.schema.safeParse({ attemptNumber: 2 }).success).toBe(false)
})

it("runs a pinned playground release through the local managed pool, including a real retry", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "flaretask-playground-"))
  const supervisor = createSupervisorServer({ cacheDir })
  let cp: LocalControlPlaneHarness | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      supervisor.once("error", reject)
      supervisor.listen(0, "127.0.0.1", resolve)
    })
    const port = (supervisor.address() as AddressInfo).port
    cp = await startLocalControlPlane({
      LOCAL_SUPERVISOR_URL: "http://127.0.0.1:" + port,
      LOCAL_RUNNER_AUTH_BYPASS: "0",
      MANAGED_MAX_INSTANCES: "1",
      ENVIRONMENT: "production",
    })
    const apiKey = randomUUID()
    const project = { projectId: "playground", environment: "production" }
    await cp.seedProjectAndKey({ ...project, apiKey, tenantId: "local", shardCount: 1 })
    const apiUrl = cp.baseUrl
    const { releaseId, manifest } = await deployProjectRelease({
      ...project, apiUrl, apiKey, projectRoot: resolve("examples/playground"), setAsDefault: false,
    })
    expect(manifest.schedules).toEqual([])
    expect(manifest.tasks.map(t => t.id).sort()).toEqual(["catalog.sync", "daily.digest", "report.summary"])
    for (const task of manifest.tasks) {
      expect(task).toMatchObject({
        pool: "cloudflare", runtime: "node22-slim", timeoutSec: 10, queueName: "playground", queueConcurrencyLimit: 1,
        retry: task.id === "catalog.sync"
          ? { maxAttempts: 2, backoff: "fixed", initialDelayMs: 1000, randomize: false }
          : { maxAttempts: 1 },
      })
    }

    const client = createTasksClient({ apiUrl, apiKey, preferredReleaseId: releaseId, defaultReleaseMode: "strict" })
    const cases = [
      {
        taskId: "report.summary", input: { rows: [2, 3] }, output: { count: 2, mean: "2.50" },
        logs: ["Averaged 2 rows"],
      },
      {
        taskId: "daily.digest", input: { scheduledAt: "2026-01-31T23:59:59.999Z" },
        output: { date: "2026-01-31", items: 3, total: 42 }, logs: ["Prepared digest for 2026-01-31 UTC"],
      },
      {
        taskId: "catalog.sync", input: {}, output: { synced: 3, attempts: 2 },
        logs: ["Attempt 1 failed with Busy", "Synced 3 items on retry"],
      },
    ]
    for (const { taskId, input, output, logs } of cases) {
      const { runId } = await client.trigger(taskId, input)
      const result = await client.waitForRun(runId, { maxWaitMs: 15_000 })
      expect(result).toMatchObject({ ok: true, output })
      const detail = await client.getRun(runId)
      expect(detail).toMatchObject({
        runId, taskId, releaseId, status: "succeeded", pool: "cloudflare", queueName: "playground",
        attemptCount: logs.length, maxAttempts: logs.length, output: { kind: "inline", json: output }, error: null,
      })
      const response = await fetch(apiUrl + "/v1/runs/" + runId + "/logs", {
        headers: { authorization: "Bearer " + apiKey },
      })
      expect(response.status).toBe(200)
      const data = await response.json() as { runId: string; chunks: number; entries: LogEntry[] }
      expect(data.runId).toBe(runId)
      expect(data.chunks).toBe(logs.length)
      const entries = data.entries.sort((a, b) => a.ts - b.ts)
      expect(entries.map(e => e.message)).toEqual(logs)
      for (const entry of entries) expect(entry).toMatchObject({ ts: expect.any(Number), level: "info", stream: "stdout" })
    }
  } finally {
    supervisor.close()
    await cp?.dispose()
    rmSync(cacheDir, { recursive: true, force: true, maxRetries: 4 })
  }
})
