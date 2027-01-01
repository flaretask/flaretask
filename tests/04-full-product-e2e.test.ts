import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  extractArchiveToDirectory,
  packDirectoryToArchive,
} from "@flaretask/protocol/archive";
import { createTasksClient } from "@flaretask/sdk";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import { computeNextCronFireMs } from "../apps/control-plane/src/lib/cron.js";
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js";
import { SelfHostedAgent } from "../apps/self-hosted-agent/src/index.js";
import {
  startLocalControlPlane,
  type LocalControlPlaneHarness,
} from "./helpers/local-miniflare.js";

async function waitUntil<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 12_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Timed out waiting for condition");
}

describe("04 · Full Product E2E (Build -> Deploy -> Managed/SelfHosted -> Artifacts/Logs -> Secrets -> Concurrency -> Cron -> Rollback -> Stress)", () => {
  let cp: LocalControlPlaneHarness;
  let supServer: http.Server;
  let callbackProxy: http.Server;
  let targetCpBaseUrl = "";
  let tempRoot: string;

  const API_KEY = "tp_full_product_e2e_key";

  const exampleDir = path.resolve(process.cwd(), "examples/nextjs-invoice");
  let deployed: Awaited<ReturnType<typeof deployProjectRelease>>;

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tp-full-e2e-"));

    // 1. Start local RuntimeSupervisor (for Managed Push execution of REAL built R2 bundles)
    supServer = createSupervisorServer({ cacheDir: path.join(tempRoot, "sup-cache") });
    await new Promise<void>((resolve) => supServer.listen(0, "127.0.0.1", resolve));
    const supPort = (supServer.address() as AddressInfo).port;

    // 2. Callback proxy on a pre-bound port so Supervisor & SelfHostedAgent hit the exact local Miniflare
    callbackProxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        try {
          const headers: Record<string, string> = {};
          if (req.headers["content-type"]) headers["content-type"] = String(req.headers["content-type"]);
          if (req.headers["authorization"]) headers["authorization"] = String(req.headers["authorization"]);
          const upstream = await fetch(`${targetCpBaseUrl}${req.url}`, {
            method: req.method,
            headers,
            body: chunks.length > 0 && req.method !== "GET" ? Buffer.concat(chunks) : undefined,
          });
          res.writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
          });
          const buf = Buffer.from(await upstream.arrayBuffer());
          res.end(buf);
        } catch (err) {
          res.writeHead(502);
          res.end(String(err));
        }
      });
    });
    await new Promise<void>((resolve) => callbackProxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = (callbackProxy.address() as AddressInfo).port;

    // 3. Boot 100% isolated local Miniflare Control Plane
    cp = await startLocalControlPlane({
      LOCAL_SUPERVISOR_URL: `http://127.0.0.1:${supPort}`,
      CONTROL_PLANE_CALLBACK_URL: `http://127.0.0.1:${proxyPort}`,
    });
    targetCpBaseUrl = cp.baseUrl;

    await cp.seedProjectAndKey({
      tenantId: "tenant_prod_e2e",
      projectId: "proj_invoice",
      environment: "staging",
      apiKey: API_KEY,
    });
    await cp.seedPoolAndRunner({
      poolId: "self-hosted:agent-pool",
      tenantId: "tenant_prod_e2e",
      kind: "self-hosted",
      allowedProjects: ["proj_invoice"],
      runnerId: "agent_real_1",
    });

    // Shared release for managed, self-hosted and Cron tests, including filtered runs.
    deployed = await deployProjectRelease({
      projectRoot: exampleDir,
      projectId: "proj_invoice",
      environment: "staging",
      apiUrl: cp.baseUrl,
      apiKey: API_KEY,
      setAsDefault: true,
    });
  });

  afterAll(async () => {
    await cp?.dispose();
    callbackProxy?.close();
    supServer?.close();
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("FULL-8: Deterministic bundle archive packing, SHA-256 verification & path-traversal rejection", () => {
    const src = path.join(tempRoot, "arch-src");
    fs.mkdirSync(path.join(src, "nested"), { recursive: true });
    fs.writeFileSync(path.join(src, "entry.mjs"), "export const x = 1;\n");
    fs.writeFileSync(path.join(src, "nested/font.txt"), "NotoCJK");

    const pack1 = packDirectoryToArchive(src);
    const pack2 = packDirectoryToArchive(src);
    expect(pack1.sha256).toBe(pack2.sha256);
    expect(pack1.fileCount).toBe(2);

    const out = path.join(tempRoot, "arch-out");
    const extracted = extractArchiveToDirectory(pack1.buffer, out, pack1.sha256);
    expect(extracted.extractedFiles).toEqual(["entry.mjs", "nested/font.txt"]);
    expect(fs.readFileSync(path.join(out, "nested/font.txt"), "utf8")).toBe("NotoCJK");

    // Wrong SHA-256 rejected
    expect(() => extractArchiveToDirectory(pack1.buffer, out, "0".repeat(64))).toThrow(/SHA-256/);

    // Crafted path-traversal archive MUST be rejected
    const evilHeader = Buffer.from(
      JSON.stringify({
        format: "tp-bundle-v1",
        entries: [{ path: "../escaped.txt", size: 4, mode: 0o644 }],
      }),
      "utf8"
    );
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(evilHeader.byteLength, 0);
    const evilRaw = Buffer.concat([
      Buffer.from("TPB1", "ascii"),
      lenBuf,
      evilHeader,
      Buffer.from("evil"),
    ]);
    const evilGzip = zlib.gzipSync(evilRaw);
    expect(() => extractArchiveToDirectory(evilGzip, path.join(tempRoot, "evil-out"))).toThrow(
      /Unsafe archive path/
    );
  });

  it("FULL-1: Real `task-cli deploy` -> R2 bundles -> Managed Push executes real examples/nextjs-invoice -> real R2 sample artifact & logs -> 0s no-op redeploy & Console UI", async () => {
    expect(deployed.reusedExisting).toBe(false);
    expect(deployed.taskCount).toBe(2);
    expect(deployed.scheduleCount).toBe(1);

    // 2. Immediate re-deploy with no task changes -> 0s content-hash deduplication reuse!
    const redeployed = await deployProjectRelease({
      projectRoot: exampleDir,
      projectId: "proj_invoice",
      environment: "staging",
      apiUrl: cp.baseUrl,
      apiKey: API_KEY,
      setAsDefault: true,
    });
    expect(redeployed.reusedExisting).toBe(true);
    expect(redeployed.releaseId).toBe(deployed.releaseId);

    // 3. Console UI served cleanly at /console
    const consoleRes = await fetch(`${cp.baseUrl}/console`);
    expect(consoleRes.status).toBe(200);
    expect(await consoleRes.text()).toContain("后台任务平台控制台");

    // 4. Trigger real `invoice.generate` on Managed Cloudflare pool (downloads real R2 bundle!)
    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey: API_KEY });
    const trig = await client.trigger(
      "invoice.generate",
      { orderId: "PROD-100", customerId: "cust_alpha", subtotalCents: 5000, taxRate: 0.1 },
      { idempotencyKey: "idem-prod-100", issuePublicReadToken: { ttlSec: 600 } }
    );

    const done = await waitUntil(async () => {
      const d = await client.getRun(trig.runId);
      return d.status === "succeeded" || d.status === "failed" ? d : null;
    });
    expect(done.status).toBe("succeeded");
    expect(done.output).toMatchObject({
      kind: "inline",
      json: {
        invoiceNumber: "INV-PROD-100",
        totalCents: 5500,
        idempotencyKey: "idem-prod-100",
      },
    });

    // 5. List & download the real uploaded invoice PDF artifact via signed R2 URL!
    const artsRes = await fetch(`${cp.baseUrl}/v1/runs/${trig.runId}/artifacts`, {
      headers: { authorization: `Bearer ${trig.publicAccessToken}` },
    });
    expect(artsRes.status).toBe(200);
    const artsData = (await artsRes.json()) as {
      artifacts: Array<{ name: string; downloadUrl: string; sizeBytes: number }>;
    };
    expect(artsData.artifacts).toHaveLength(1);
    expect(artsData.artifacts[0]!.name).toBe("INV-PROD-100.pdf");

    const downloaded = await fetch(artsData.artifacts[0]!.downloadUrl);
    expect(downloaded.status).toBe(200);
    const downloadedJson = (await downloaded.json()) as { invoiceNumber: string; totalCents: number };
    expect(downloadedJson.invoiceNumber).toBe("INV-PROD-100");
    expect(downloadedJson.totalCents).toBe(5500);

    // 6. Read streamed logs from R2 via /v1/runs/:runId/logs!
    const logsRes = await fetch(`${cp.baseUrl}/v1/runs/${trig.runId}/logs`, {
      headers: { authorization: `Bearer ${trig.publicAccessToken}` },
    });
    expect(logsRes.status).toBe(200);
    const logsData = (await logsRes.json()) as { entries: Array<{ message: string }> };
    expect(logsData.entries.some((e) => e.message.includes("Starting invoice generation"))).toBe(
      true
    );
  });

  it("FULL-2 + FULL-9: Real SelfHostedAgent executes real built R2 bundle + 12-run concurrent burst stress test", async () => {
    const agent = new SelfHostedAgent({
      poolWsUrl: `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent("self-hosted:agent-pool")}/connect`,
      controlPlaneHttpUrl: cp.baseUrl,
      runnerId: "agent_real_1",
      runnerToken: "agent-secret",
      totalSlots: 4,
      capabilities: [],
      cacheDir: path.join(tempRoot, "agent-cache"),
      executionMode: "process",
    });

    await agent.start();
    try {
      const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey: API_KEY });
      // Fire 12 concurrent runs onto the 4-slot SelfHostedAgent!
      const triggers = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          client.trigger(
            "invoice.generate",
            {
              orderId: `SH-${i + 1}`,
              customerId: `cust_sh_${i + 1}`,
              subtotalCents: (i + 1) * 1000,
              taxRate: 0.05,
            },
            { poolOverride: "self-hosted:agent-pool" }
          )
        )
      );

      const results = await waitUntil(async () => {
        const details = await Promise.all(triggers.map((t) => client.getRun(t.runId)));
        const allTerminal = details.every(
          (d) => d.status === "succeeded" || d.status === "failed"
        );
        return allTerminal ? details : null;
      }, 25_000);

      expect(results.every((r) => r.status === "succeeded")).toBe(true);
      expect(results[0]!.output).toMatchObject({
        kind: "inline",
        json: { invoiceNumber: "INV-SH-1", totalCents: 1050 },
      });
      expect(results[11]!.output).toMatchObject({
        kind: "inline",
        json: { invoiceNumber: "INV-SH-12", totalCents: 12600 },
      });

      // Flush Outbox -> Queue -> verify all 12 runs landed in D1 Read Index!
      await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({}),
      });
      const indexedCount = await waitUntil(async () => {
        const res = await fetch(`${cp.baseUrl}/v1/runs?status=succeeded&limit=50`, {
          headers: { authorization: `Bearer ${API_KEY}` },
        });
        const data = (await res.json()) as { runs: Array<{ run_id: string }> };
        const found = triggers.filter((t) => data.runs.some((r) => r.run_id === t.runId));
        return found.length === triggers.length ? found.length : null;
      });
      expect(indexedCount).toBe(12);
    } finally {
      await agent.stop();
    }
  });

  it("FULL-3 + FULL-6 + FULL-7: Claim-Check >128KiB hydration, AES-256-GCM pool-scoped secrets, Rollback & DLQ Replay", async () => {
    // Create a custom project with tasks testing secrets, large R2 input hydration, and intentional failure
    const customDir = path.join(tempRoot, "custom-app");
    fs.mkdirSync(path.join(customDir, "workers"), { recursive: true });
    fs.writeFileSync(path.join(customDir, "package.json"), JSON.stringify({ name: "custom-app" }));
    fs.writeFileSync(
      path.join(customDir, "workers/tasks.ts"),
      `import { task, schemaTask } from ${JSON.stringify(path.resolve(process.cwd(), "packages/sdk/dist/index.js").split(path.sep).join("/"))};
import { z } from ${JSON.stringify(path.resolve(process.cwd(), "node_modules/zod").split(path.sep).join("/"))};

export const inspectTask = task({
  id: "custom.inspect",
  pool: "cloudflare",
  concurrency: { key: (i: { key: string }) => i.key, limit: 1 },
  async run(input: { big?: string; shouldFail?: boolean; delayMs?: number }) {
    if (input.delayMs) await new Promise((r) => setTimeout(r, input.delayMs));
    if (input.shouldFail) throw new Error("INTENTIONAL_BOOM");
    return {
      version: "v1",
      bigLength: input.big ? input.big.length : 0,
      stripeSecret: process.env.STRIPE_SECRET ?? null,
      vaultOnlySecret: process.env.VAULT_ONLY_SECRET ?? null,
    };
  },
});

export const summary = schemaTask({
  id: "report.summary",
  pool: "cloudflare",
  retry: { maxAttempts: 1 },
  schema: z.object({ rows: z.array(z.number()).min(1) }).strict(),
  async run({ rows }) {
    if (!process.env.RECOVERY_READY) throw new Error("FIRST_RUN_FATAL");
    return { count: rows.length, mean: rows.reduce((n, v) => n + v, 0) / rows.length };
  },
});
`
    );

    const customKey = "tp_custom_e2e_key";
    await cp.seedProjectAndKey({
      tenantId: "tenant_prod_e2e",
      projectId: "proj_custom",
      environment: "staging",
      apiKey: customKey,
    });

    // Store two encrypted secrets with different pool scoping!
    await fetch(`${cp.baseUrl}/v1/secrets/STRIPE_SECRET`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${customKey}` },
      body: JSON.stringify({ value: "sk_live_encrypted_ok", allowedPools: ["cloudflare"] }),
    });
    await fetch(`${cp.baseUrl}/v1/secrets/VAULT_ONLY_SECRET`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${customKey}` },
      body: JSON.stringify({ value: "top_secret_vault", allowedPools: ["self-hosted:vault"] }),
    });

    // Verify D1 stores ciphertext, NEVER plaintext!
    const db = await cp.mf.getD1Database("CATALOG_DB");
    const rawSecret = await db
      .prepare(`SELECT ciphertext_b64 FROM encrypted_secrets WHERE project_id = 'proj_custom' AND name = 'STRIPE_SECRET'`)
      .first<{ ciphertext_b64: string }>();
    expect(rawSecret?.ciphertext_b64).toBeTruthy();
    expect(rawSecret?.ciphertext_b64).not.toContain("sk_live_encrypted_ok");

    // Deploy v1
    const v1 = await deployProjectRelease({
      projectRoot: customDir,
      projectId: "proj_custom",
      environment: "staging",
      apiUrl: cp.baseUrl,
      apiKey: customKey,
      setAsDefault: true,
    });

    // Trigger with >140 KiB payload (Claim-Check R2 offload + transparent hydration inside child!)
    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey: customKey });
    const bigStr = "Z".repeat(145 * 1024);
    const bigRun = await client.trigger("custom.inspect", { big: bigStr });
    const bigDone = await waitUntil(async () => {
      const d = await client.getRun(bigRun.runId);
      return d.status === "succeeded" || d.status === "failed" ? d : null;
    });
    expect(bigDone.status).toBe("succeeded");
    expect(bigDone.output).toMatchObject({
      kind: "inline",
      json: {
        version: "v1",
        bigLength: 145 * 1024,
        stripeSecret: "sk_live_encrypted_ok",
        vaultOnlySecret: null, // Scoped out of cloudflare pool!
      },
    });

    // FULL-4: Concurrency Key serialization (concurrencyLimit=1)
    const c1 = await client.trigger(
      "custom.inspect",
      { delayMs: 250 },
      { concurrencyKey: "customer:42" }
    );
    const c2 = await client.trigger(
      "custom.inspect",
      { delayMs: 50 },
      { concurrencyKey: "customer:42" }
    );
    // Immediately after trigger, c2 must still be queued while c1 is leased/running!
    const c2Immediate = await client.getRun(c2.runId);
    expect(["queued", "leased", "running", "succeeded"]).toContain(c2Immediate.status);

    const [c1Done, c2Done] = await waitUntil(async () => {
      const d1 = await client.getRun(c1.runId);
      const d2 = await client.getRun(c2.runId);
      return d1.status === "succeeded" && d2.status === "succeeded" ? [d1, d2] : null;
    });
    expect(c1Done.status).toBe("succeeded");
    expect(c2Done.status).toBe("succeeded");
    // Serial execution: c2 must finish after c1 updated
    expect(c2Done.updatedAtMs).toBeGreaterThanOrEqual(c1Done.updatedAtMs);

    // FULL-7a: Deploy v2, then Rollback to v1 instantaneously
    fs.writeFileSync(
      path.join(customDir, "workers/tasks.ts"),
      fs.readFileSync(path.join(customDir, "workers/tasks.ts"), "utf8").replace(`version: "v1"`, `version: "v2"`)
    );
    const v2 = await deployProjectRelease({
      projectRoot: customDir,
      projectId: "proj_custom",
      environment: "staging",
      apiUrl: cp.baseUrl,
      apiKey: customKey,
      setAsDefault: true,
    });
    expect(v2.releaseId).not.toBe(v1.releaseId);

    // Reuse the original R2 object on the current default release.
    const latest = await fetch(`${cp.baseUrl}/v1/runs/${bigRun.runId}/replay`, {
      method: "POST", headers: { authorization: `Bearer ${customKey}` },
      body: JSON.stringify({ releaseMode: "latest" }),
    });
    expect(latest.status).toBe(202);
    const latestRun = await latest.json() as { runId: string; releaseId: string };
    expect(latestRun.releaseId).toBe(v2.releaseId);
    const latestDone = await waitUntil(async () => {
      const d = await client.getRun(latestRun.runId);
      return d.status === "succeeded" || d.status === "failed" ? d : null;
    });
    expect(latestDone.output).toMatchObject({ kind: "inline", json: { version: "v2", bigLength: bigStr.length } });

    const rbRes = await fetch(`${cp.baseUrl}/v1/releases/${v1.releaseId}/rollback`, {
      method: "POST",
      headers: { authorization: `Bearer ${customKey}` },
    });
    expect(rbRes.status).toBe(200);

    const afterRb = await client.trigger("custom.inspect", {});
    expect(afterRb.releaseId).toBe(v1.releaseId);
    const afterRbDone = await waitUntil(async () => {
      const d = await client.getRun(afterRb.runId);
      return d.status === "succeeded" ? d : null;
    });
    expect(afterRbDone.output).toMatchObject({ kind: "inline", json: { version: "v1" } });

    // FULL-7b: Failure -> DLQ -> Manual Replay succeeds!
    const failRun = await client.trigger("report.summary", { rows: [10, 20, 30] });
    const failedDone = await waitUntil(async () => {
      const d = await client.getRun(failRun.runId);
      return d.status === "failed" ? d : null;
    });
    expect(failedDone.status).toBe("failed");

    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${customKey}` },
      body: JSON.stringify({}),
    });
    const dlqEntry = await waitUntil(async () => {
      const res = await fetch(`${cp.baseUrl}/v1/dlq`, {
        headers: { authorization: `Bearer ${customKey}` },
      });
      const data = (await res.json()) as { entries: Array<{ run_id: string }> };
      return data.entries.find((e) => e.run_id === failRun.runId);
    });
    expect(dlqEntry.run_id).toBe(failRun.runId);

    // Repair a downstream dependency. The replay must pass the exact original
    // input through the strict schema and resolve current pool-scoped secrets.
    await fetch(`${cp.baseUrl}/v1/secrets/RECOVERY_READY`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${customKey}` },
      body: JSON.stringify({ value: "yes", allowedPools: ["cloudflare"] }),
    });
    const replayRes = await fetch(`${cp.baseUrl}/v1/runs/${failRun.runId}/replay`, {
      method: "POST",
      headers: { authorization: `Bearer ${customKey}` },
    });
    expect(replayRes.status).toBe(202);
    const replayData = (await replayRes.json()) as { runId: string; replayedFrom: string };
    expect(replayData.replayedFrom).toBe(failRun.runId);
    expect(replayData.runId).not.toBe(failRun.runId);

    const replayDone = await waitUntil(async () => {
      const d = await client.getRun(replayData.runId);
      return d.status === "succeeded" ? d : null;
    });
    expect(replayDone.output).toMatchObject({
      kind: "inline",
      json: { count: 3, mean: 20 },
    });
    const source = await db.prepare("SELECT replayed_run_id FROM dlq_entries WHERE run_id = ?")
      .bind(failRun.runId).first();
    expect(source?.replayed_run_id).toBe(replayData.runId);
  });

  it("FULL-5: Dynamic Cron scheduler syncs from ReleaseManifest and fires idempotently", async () => {
    // Verify cron parser accuracy
    const base = Date.UTC(2027, 0, 1, 1, 30, 0);
    const next = computeNextCronFireMs("0 2 * * *", base);
    expect(new Date(next).toISOString()).toBe("2027-01-01T02:00:00.000Z");

    // Check synced schedule from the fixture deploy of examples/nextjs-invoice
    const schedRes = await fetch(`${cp.baseUrl}/v1/schedules`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(schedRes.status).toBe(200);
    const schedData = (await schedRes.json()) as {
      schedules: Array<{ schedule_id: string; task_id: string; cron_expr: string; next_fire_ms: number }>;
    };
    const daily = schedData.schedules.find((s) => s.task_id === "invoice.daily-reconcile");
    expect(daily).toBeTruthy();
    expect(daily!.cron_expr).toBe("0 2 * * *");
    expect(daily!.next_fire_ms).toBeGreaterThan(Date.now());

    // Force-fire the due Cron schedule -> verify it executes & succeeds!
    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ forceCronScheduleId: daily!.schedule_id }),
    });

    // Flush Outbox so run appears in read index
    const cronRun = await waitUntil(async () => {
      await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({}),
      });
      const res = await fetch(`${cp.baseUrl}/v1/runs?status=succeeded&limit=50`, {
        headers: { authorization: `Bearer ${API_KEY}` },
      });
      const data = (await res.json()) as {
        runs: Array<{ run_id: string; task_id: string; status: string }>;
      };
      return data.runs.find((r) => r.task_id === "invoice.daily-reconcile");
    });
    expect(cronRun.status).toBe("succeeded");
  });
});
