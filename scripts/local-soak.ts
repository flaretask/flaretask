/** Repeated end-to-end execution on one isolated local control plane. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createTasksClient } from "@flaretask/sdk";
import { startLocalControlPlane } from "../tests/helpers/local-miniflare.js";
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import type { generateInvoice } from "../examples/nextjs-invoice/workers/invoice.js";

async function soak() {
  const seconds = Number(process.argv[2] ?? 60);
  const gap = Number(process.argv[3] ?? 5);
  assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 259200, "Use 1 to 259200 seconds.");
  assert.ok(Number.isFinite(gap) && gap >= 1 && gap <= 300, "Use 1 to 300 seconds between batches.");
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "flaretask-soak-"));
  const server = createSupervisorServer({ cacheDir });
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  let local: Awaited<ReturnType<typeof startLocalControlPlane>> | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    local = await startLocalControlPlane({ LOCAL_SUPERVISOR_URL: "http://127.0.0.1:" + address.port });
    assert.match(local.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    const auth = { projectId: "proj_soak", environment: "staging", apiKey: randomUUID() };
    await local.seedProjectAndKey({ ...auth, tenantId: "local" });
    const opts = { ...auth, apiUrl: local.baseUrl };
    const { releaseId } = await deployProjectRelease({
      ...opts, projectRoot: path.resolve("examples/nextjs-invoice"), setAsDefault: false,
    });
    const client = createTasksClient({ ...opts, preferredReleaseId: releaseId, defaultReleaseMode: "strict" });
    const start = performance.now();
    let completed = 0;
    let reportAt = 0;
    let worstMs = 0;
    const stats = () => console.log(JSON.stringify({ elapsedSeconds: Math.round((performance.now() - start) / 1000),
      completed, worstBatchMs: Math.round(worstMs), nodeRssMiB: Math.round(process.memoryUsage().rss / 1048576) }));
    while (performance.now() - start < seconds * 1000 && !stop.signal.aborted) {
      const t = performance.now();
      const results = await Promise.allSettled([0, 1, 2, 3].map(async index => {
        const orderId = "sample-" + (completed + index);
        const result = await client.triggerAndWait<typeof generateInvoice>("invoice.generate",
          { orderId, customerId: String(index), subtotalCents: 1000, taxRate: 0.08 },
          { maxWaitMs: 45_000, idempotencyKey: orderId, concurrencyKey: String(index) });
        assert.ok(result.ok, "Invoice task failed");
        assert.equal(result.output.invoiceNumber, "INV-" + orderId);
        assert.equal(result.output.totalCents, 1080);
        assert.ok(result.output.artifactId);
      }));
      for (const item of results) if (item.status === "rejected") throw item.reason;
      completed += results.length;
      worstMs = Math.max(worstMs, performance.now() - t);
      if (performance.now() >= reportAt) { stats(); reportAt = performance.now() + 60_000; }
      const remaining = seconds * 1000 - (performance.now() - start);
      if (remaining > 0) await delay(Math.min(gap * 1000, remaining), undefined, { signal: stop.signal })
        .catch(error => { if (!stop.signal.aborted) throw error; });
    }
    stats();
    if (stop.signal.aborted) throw new Error("Soak test interrupted.");
  } finally {
    try { await local?.dispose(); }
    finally {
      server.close();
      server.closeAllConnections();
      await rm(cacheDir, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}
soak().catch(error => { console.error(error.message); process.exitCode = 1; });
