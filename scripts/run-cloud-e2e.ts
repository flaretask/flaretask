import assert from "node:assert/strict";
import path from "node:path";
import { createTasksClient } from "@flaretask/sdk";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import { DevPullRunner } from "../packages/cli/src/dev-runner.js";
import { runAgentChecks } from "./cloud-sdk-checks.js";

const CLOUD_URL = process.env.CLOUD_TEST_URL ?? "";
const WS_URL = CLOUD_URL.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
function testKey(name: "CLOUD_STAGING_KEY" | "CLOUD_DEV_KEY"): string {
  const value = process.env[name];
  if (!value) throw new Error("Missing " + name + " for the isolated cloud test");
  return value;
}
const STAGING_KEY = testKey("CLOUD_STAGING_KEY");
const DEV_KEY = testKey("CLOUD_DEV_KEY");

async function waitUntil<T>(
  label: string,
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 45_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function run(): Promise<void> {
  assert.match(CLOUD_URL, /^https:\/\/tp-test-[a-z0-9-]+-control-plane\.[a-z0-9-]+\.workers\.dev$/);
  assert.equal(new URL(CLOUD_URL).hostname, process.env.CLOUD_TEST_CONFIRM_HOST, "Confirm a dedicated disposable host");
  const results: Array<{ name: string; status: string; ms: number; detail: string }> = [];

  async function step(name: string, fn: () => Promise<string>): Promise<void> {
    const t0 = Date.now();
    try {
      const detail = await fn();
      const ms = Date.now() - t0;
      console.log(`✅ [PASS] ${name} (${ms}ms) — ${detail}`);
      results.push({ name, status: "PASS", ms, detail });
    } catch (err) {
      const ms = Date.now() - t0;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`❌ [FAIL] ${name} (${ms}ms) — ${msg}`);
      results.push({ name, status: "FAIL", ms, detail: msg });
      throw err;
    }
  }

  // CLOUD-1: Health + Console UI
  await step("CLOUD-1: Live Worker /healthz & Console UI", async () => {
    const h = await fetch(`${CLOUD_URL}/healthz`);
    assert.equal(h.status, 200);
    const hj = (await h.json()) as { ok: boolean; version: string };
    assert.equal(hj.ok, true);

    const c = await fetch(`${CLOUD_URL}/console`);
    assert.equal(c.status, 200);
    const html = await c.text();
    assert.ok(html.includes("FlareTask"));
    assert.ok(html.includes("后台任务平台控制台"));
    return `version=${hj.version}, console=${html.length}B`;
  });

  // CLOUD-2: Real flaretask deploy -> real Cloudflare R2 + D1 + Cron sync + 0s content-hash dedup
  let deployedReleaseId = "";
  await step("CLOUD-2: flaretask deploy -> Real R2 bundles, D1 release, Cron sync & 0s dedup", async () => {
    const exampleDir = path.resolve(process.cwd(), "examples/nextjs-invoice");
    const first = await deployProjectRelease({
      projectRoot: exampleDir,
      projectId: "proj_cloud_demo",
      environment: "staging",
      apiUrl: CLOUD_URL,
      apiKey: STAGING_KEY,
      setAsDefault: true,
    });
    deployedReleaseId = first.releaseId;
    assert.equal(first.taskCount, 2);
    assert.equal(first.scheduleCount, 1);

    const second = await deployProjectRelease({
      projectRoot: exampleDir,
      projectId: "proj_cloud_demo",
      environment: "staging",
      apiUrl: CLOUD_URL,
      apiKey: STAGING_KEY,
      setAsDefault: true,
    });
    assert.equal(second.reusedExisting, true);
    assert.equal(second.releaseId, first.releaseId);

    const schedRes = await fetch(`${CLOUD_URL}/v1/schedules`, {
      headers: { authorization: `Bearer ${STAGING_KEY}` },
    });
    const schedData = (await schedRes.json()) as { schedules: Array<{ task_id: string }> };
    assert.ok(schedData.schedules.some((s) => s.task_id === "invoice.daily-reconcile"));

    return `releaseId=${first.releaseId}, reusedOn2nd=${second.reusedExisting}, schedules=${schedData.schedules.length}`;
  });

  // CLOUD-3: REAL CLOUDFLARE CONTAINER MICROVM EXECUTION (PoC-1 LIVE!)
  await step("CLOUD-3: REAL Cloudflare Container MicroVM executes invoice.generate + R2 sample artifact + R2 logs + Queues Read Index", async () => {
    const client = createTasksClient({ apiUrl: CLOUD_URL, apiKey: STAGING_KEY });

    const tStart = Date.now();
    const trig = await client.trigger(
      "invoice.generate",
      { orderId: "CF-CONTAINER-1", customerId: "cust_cf_1", subtotalCents: 8000, taxRate: 0.1 },
      { idempotencyKey: `idem-cf-container-${Date.now()}`, issuePublicReadToken: { ttlSec: 900 } }
    );
    assert.ok(trig.publicAccessToken);

    const finished = await waitUntil(
      "Cloudflare Container run completion",
      async () => {
        const d = await client.getRun(trig.runId, { publicAccessToken: trig.publicAccessToken });
        if (d.status === "succeeded" || d.status === "failed") return d;
        return null;
      },
      60_000
    );
    const coldMs = Date.now() - tStart;
    assert.equal(
      finished.status,
      "succeeded",
      `Container run failed: ${JSON.stringify(finished.error)}`
    );
    assert.deepEqual((finished.output as { json: { invoiceNumber: string; totalCents: number } }).json.invoiceNumber, "INV-CF-CONTAINER-1");
    assert.equal((finished.output as { json: { totalCents: number } }).json.totalCents, 8800);

    // Anti-IDOR verification with publicAccessToken
    const idor = await fetch(`${CLOUD_URL}/v1/runs/run_s0_other0000000`, {
      headers: { authorization: `Bearer ${trig.publicAccessToken}` },
    });
    assert.equal(idor.status, 403);

    // Download generated PDF artifact from real Cloudflare R2 via signed URL
    const artsRes = await fetch(`${CLOUD_URL}/v1/runs/${trig.runId}/artifacts`, {
      headers: { authorization: `Bearer ${trig.publicAccessToken}` },
    });
    const arts = (await artsRes.json()) as {
      artifacts: Array<{ name: string; downloadUrl: string; sizeBytes: number }>;
    };
    assert.ok(arts.artifacts.some((a) => a.name === "INV-CF-CONTAINER-1.pdf"));
    const pdfRes = await fetch(arts.artifacts[0]!.downloadUrl);
    assert.equal(pdfRes.status, 200);
    const pdfJson = (await pdfRes.json()) as { invoiceNumber: string };
    assert.equal(pdfJson.invoiceNumber, "INV-CF-CONTAINER-1");

    // Read logs streamed from real Cloudflare Container -> real Cloudflare R2
    const logsRes = await fetch(`${CLOUD_URL}/v1/runs/${trig.runId}/logs`, {
      headers: { authorization: `Bearer ${trig.publicAccessToken}` },
    });
    const logs = (await logsRes.json()) as { entries: Array<{ message: string }> };
    assert.ok(logs.entries.some((e) => e.message.includes("Starting invoice generation")));

    // Second warm execution on the same Cloudflare Container to measure warm latency!
    const tWarm = Date.now();
    const warmTrig = await client.trigger("invoice.generate", {
      orderId: "CF-WARM-2",
      customerId: "cust_cf_2",
      subtotalCents: 2000,
      taxRate: 0.05,
    });
    const warmDone = await waitUntil(
      "Warm container run",
      async () => {
        const d = await client.getRun(warmTrig.runId);
        return d.status === "succeeded" || d.status === "failed" ? d : null;
      },
      20_000
    );
    const warmMs = Date.now() - tWarm;
    assert.equal(warmDone.status, "succeeded");

    // Verify Outbox -> real Cloudflare Queue -> real D1 run_read_index!
    const indexed = await waitUntil(
      "Cloudflare Queue -> D1 run_read_index",
      async () => {
        const r = await fetch(`${CLOUD_URL}/v1/runs?status=succeeded&limit=20`, {
          headers: { authorization: `Bearer ${STAGING_KEY}` },
        });
        const j = (await r.json()) as { runs: Array<{ run_id: string }> };
        return j.runs.find((x) => x.run_id === trig.runId);
      },
      15_000
    );
    assert.ok(indexed);

    return `coldStart+run=${coldMs}ms, warmRun=${warmMs}ms, artifact=${arts.artifacts[0]!.name}, logs=${logs.entries.length}`;
  });

  await runAgentChecks(CLOUD_URL, STAGING_KEY, deployedReleaseId, step);

  // CLOUD-5: Real `cli dev` DevPullRunner over live TLS WSS to Cloudflare Edge
  await step("CLOUD-5: `cli dev` DevPullRunner over live TLS WSS executes local Next.js source & uploads to real R2", async () => {
    const devPool = "dev:cloud-local";
    const exampleDir = path.resolve(process.cwd(), "examples/nextjs-invoice");

    await deployProjectRelease({
      projectRoot: exampleDir,
      projectId: "proj_cloud_demo",
      environment: "dev",
      apiUrl: CLOUD_URL,
      apiKey: DEV_KEY,
      setAsDefault: true,
    });

    const devRunner = new DevPullRunner({
      projectRoot: exampleDir,
      controlPlaneWsUrl: `${WS_URL}/v1/pools/${encodeURIComponent(devPool)}/connect`,
      devToken: DEV_KEY,
      projectId: "proj_cloud_demo",
      environment: "dev",
      slots: 2,
    });
    await devRunner.start();
    try {
      await new Promise((r) => setTimeout(r, 800));
      const devClient = createTasksClient({ apiUrl: CLOUD_URL, apiKey: DEV_KEY });
      const trig = await devClient.trigger(
        "invoice.generate",
        { orderId: "DEV-CLOUD-1", customerId: "cust_dev", subtotalCents: 3500, taxRate: 0.06 },
        { poolOverride: devPool }
      );
      const done = await waitUntil(
        "cli dev cloud run",
        async () => {
          const d = await devClient.getRun(trig.runId);
          return d.status === "succeeded" || d.status === "failed" ? d : null;
        },
        20_000
      );
      assert.equal(done.status, "succeeded", `Dev run failed: ${JSON.stringify(done.error)}`);
      assert.equal((done.output as { json: { totalCents: number } }).json.totalCents, 3710);
      return `runId=${trig.runId}, totalCents=3710`;
    } finally {
      devRunner.stop();
    }
  });

  // CLOUD-6: Claim-Check >140 KiB R2 offload + Rollback
  await step("CLOUD-6: Claim-Check >140KiB R2 offload + Rollback API", async () => {
    const client = createTasksClient({ apiUrl: CLOUD_URL, apiKey: STAGING_KEY });
    const bigTrig = await client.trigger("invoice.generate", {
      orderId: "BIG-CLOUD-1",
      customerId: "cust_big",
      subtotalCents: 1000,
      taxRate: 0.1,
      extraPadding: "A".repeat(145 * 1024),
    });
    const bigDone = await waitUntil(
      "Big payload container run",
      async () => {
        const d = await client.getRun(bigTrig.runId);
        return d.status === "succeeded" || d.status === "failed" ? d : null;
      },
      30_000
    );
    assert.equal(bigDone.status, "succeeded");
    assert.equal((bigDone.output as { json: { totalCents: number } }).json.totalCents, 1100);

    const rb = await fetch(`${CLOUD_URL}/v1/releases/${deployedReleaseId}/rollback`, {
      method: "POST",
      headers: { authorization: `Bearer ${STAGING_KEY}` },
    });
    assert.equal(rb.status, 200);
    return `bigRun=${bigTrig.runId} (145KiB R2 hydrated), rollback=${deployedReleaseId}`;
  });

  console.log("\n=== CLOUDFLARE EDGE LIVE E2E SUMMARY ===");
  console.table(results);
}

run().catch((err) => {
  console.error("\nCLOUD E2E FAILED:", err);
  process.exit(1);
});
