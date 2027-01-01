/**
 * Local-only delayed admission test. Exercises the real Worker and SQLite DO,
 * without starting 10,000 executors or touching a remote account.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { startLocalControlPlane } from "../tests/helpers/local-miniflare.js";
import { createTasksClient } from "@flaretask/sdk";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";

async function main() {
  const count = Number(process.argv[2] ?? 100);
  const clients = Number(process.argv[3] ?? 8);
  assert.ok(Number.isInteger(count) && count >= 1 && count <= 10_000, "Use 1 to 10000 submissions.");
  assert.ok(Number.isInteger(clients) && clients > 0 && clients <= 32, "Use 1 to 32 submitters.");
  const local = await startLocalControlPlane();
  try {
    assert.match(local.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    const auth = { projectId: "proj_load", environment: "staging", apiKey: randomUUID() };
    await local.seedProjectAndKey({ ...auth, tenantId: "local" });
    const target = { ...auth, apiUrl: local.baseUrl, fetchImpl: ((input, init) =>
      fetch(input, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) })) as typeof fetch };
    const release = await deployProjectRelease({
      ...target, projectRoot: path.resolve("examples/nextjs-invoice"), setAsDefault: false,
    });
    const sdk = createTasksClient({ ...target, preferredReleaseId: release.releaseId, defaultReleaseMode: "strict" });
    const request = (i: number) => sdk.trigger("invoice.generate", {
      orderId: String(i), customerId: "local", subtotalCents: 1, taxRate: 0,
    }, { delay: "24h", idempotencyKey: "local-order-" + i });
    const ids: string[] = [];
    const durations: number[] = [];
    let next = 0;
    const start = performance.now();
    const complete = await Promise.allSettled(Array.from({ length: clients }, async () => {
      while (next < count) {
        const i = next++;
        const t = performance.now();
        const handle = await request(i);
        durations.push(performance.now() - t);
        assert.equal(handle.status, "scheduled");
        assert.equal(handle.deduplicated, false);
        ids[i] = handle.id;
        if (durations.length % 1000 === 0) console.log(durations.length, "scheduled");
      }
    }));
    for (const entry of complete) if (entry.status === "rejected") throw entry.reason;
    const elapsed = performance.now() - start;
    assert.equal(new Set(ids).size, count);
    const samples = [...new Set([0, Math.floor(count / 2), count - 1])];
    for (const index of samples) {
      const duplicate = await request(index);
      assert.ok(duplicate.deduplicated);
      assert.equal(duplicate.id, ids[index]);
      const run = await sdk.getRun(duplicate.id);
      assert.equal(run.status, "scheduled");
      assert.equal(run.attemptCount, 0);
    }
    durations.sort((a, b) => a - b);
    const percentile = (fraction: number) => Math.round(durations[Math.ceil(fraction * durations.length) - 1]!);
    console.log(JSON.stringify({ mode: "local delayed admission", count, clients,
      distinctIds: new Set(ids).size, duplicateAndStateChecks: samples.length,
      elapsedMs: Math.round(elapsed), p50Ms: percentile(0.50), p95Ms: percentile(0.95), p99Ms: percentile(0.99) }));
  } finally {
    await local.dispose();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
