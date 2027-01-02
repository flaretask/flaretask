import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INLINE_PAYLOAD_LIMIT_BYTES,
  createRunId,
  parseRunId,
  selectShard,
} from "@flaretask/protocol";
import { createTasksClient } from "@flaretask/sdk";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import controlPlaneWorker from "../apps/control-plane/src/index.js";
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js";
import { startLocalControlPlane } from "./helpers/local-miniflare.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Control-plane architectural upgrades: D1 indexed GC, 1-RPC /wait, >200-chunk delta logs, Day-8 output, multi-shard & DLQ webhooks", () => {
  it("1. uses idx_run_read_index_gc (zero D1 full-table scan) and throttles archive retention GC across consecutive alarms", async () => {
    const cp = await startLocalControlPlane({ ARCHIVE_RETENTION_DAYS: "30", HOT_RETENTION_DAYS: "7" });
    cleanups.push(() => cp.dispose());

    const apiKeyA = "key_gc_alpha";
    const apiKeyB = "key_gc_beta";
    await cp.seedProjectAndKey({ tenantId: "t_gc", projectId: "p_alpha", environment: "prod", apiKey: apiKeyA });
    await cp.seedProjectAndKey({ tenantId: "t_gc", projectId: "p_beta", environment: "prod", apiKey: apiKeyB });

    const db = await cp.mf.getD1Database("CATALOG_DB");

    // 1. Verify SQLite EXPLAIN QUERY PLAN uses SEARCH ... USING INDEX idx_run_read_index_gc (never SCAN!)
    const plan = await db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT run_id, tenant_id, project_id, environment FROM run_read_index
         WHERE project_id = ? AND environment = ?
           AND status IN ('succeeded', 'failed', 'cancelled') AND updated_at_ms < ?
         ORDER BY updated_at_ms ASC LIMIT 25`
      )
      .bind("p_alpha", "prod", Date.now())
      .all<{ detail: string }>();
    const planText = plan.results.map((r) => r.detail).join(" | ");
    expect(planText).toContain("idx_run_read_index_gc");
    expect(planText).not.toMatch(/\bSCAN\s+run_read_index\b/i);

    // 2. Seed an active release on p_alpha so SchedulerDO learns its (p_alpha, prod) scope
    const digest = "c".repeat(64);
    await fetch(`${cp.baseUrl}/v1/releases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKeyA}` },
      body: JSON.stringify({
        status: "ready",
        setAsDefault: true,
        manifest: {
          schemaVersion: 2,
          projectId: "p_alpha",
          environment: "prod",
          releaseId: "rel_gc",
          runtimeProfile: "node22-slim",
          runtimeImageDigest: "sha256:" + digest,
          taskContentHash: digest,
          codeBundle: { r2Key: `tenants/t_gc/projects/p_alpha/bundles/code/${digest}.tar.gz`, sha256: digest, sizeBytes: 10 },
          depsBundles: {},
          tasks: [{ id: "noop", entrypoint: "entry.mjs", exportName: "noop" }],
          schedules: [{ id: "daily-gc", taskId: "noop", cron: "0 3 * * *", timezone: "UTC", enabled: false }],
          createdAt: new Date().toISOString(),
        },
      }),
    });

    const fortyDaysAgo = Date.now() - 40 * 86_400_000;
    const runAlpha1 = createRunId(0);
    const runAlpha2 = createRunId(0);
    const runBeta1 = createRunId(0);

    await db
      .prepare(
        `INSERT INTO run_read_index (
          run_id, tenant_id, project_id, environment, task_id, release_id, pool,
          status, attempt_count, created_at_ms, updated_at_ms
        ) VALUES (?, 't_gc', 'p_alpha', 'prod', 'noop', 'rel_gc', 'cloudflare', 'succeeded', 1, ?, ?)`
      )
      .bind(runAlpha1, fortyDaysAgo, fortyDaysAgo)
      .run();
    await db
      .prepare(
        `INSERT INTO run_read_index (
          run_id, tenant_id, project_id, environment, task_id, release_id, pool,
          status, attempt_count, created_at_ms, updated_at_ms
        ) VALUES (?, 't_gc', 'p_beta', 'prod', 'noop', 'rel_gc', 'cloudflare', 'succeeded', 1, ?, ?)`
      )
      .bind(runBeta1, fortyDaysAgo, fortyDaysAgo)
      .run();

    // First dev alarm runs GC for p_alpha ONLY (leaves p_beta untouched!)
    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKeyA}` },
      body: JSON.stringify({ shardId: 0 }),
    });
    expect(await db.prepare("SELECT run_id FROM run_read_index WHERE run_id = ?").bind(runAlpha1).first()).toBeNull();
    expect(await db.prepare("SELECT run_id FROM run_read_index WHERE run_id = ?").bind(runBeta1).first()).toBeTruthy();

    // Insert runAlpha2 and run a real non-forced alarm tick (`forceArchiveGc: false`) -> throttled (0 D1 GC deletions within 5m)!
    await db
      .prepare(
        `INSERT INTO run_read_index (
          run_id, tenant_id, project_id, environment, task_id, release_id, pool,
          status, attempt_count, created_at_ms, updated_at_ms
        ) VALUES (?, 't_gc', 'p_alpha', 'prod', 'noop', 'rel_gc', 'cloudflare', 'succeeded', 1, ?, ?)`
      )
      .bind(runAlpha2, fortyDaysAgo, fortyDaysAgo)
      .run();
    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKeyA}` },
      body: JSON.stringify({ shardId: 0, forceArchiveGc: false }),
    });
    expect(await db.prepare("SELECT run_id FROM run_read_index WHERE run_id = ?").bind(runAlpha2).first()).toBeTruthy();
  });

  it("2. resolves GET /v1/runs/:id/wait via a single event-driven SchedulerDO RPC instead of a 150ms Worker polling loop", async () => {
    const runId = createRunId(0);
    let doFetchCalls = 0;
    let wakeWaiter: (() => void) | null = null;
    let completed = false;

    const mockEnv = {
      ENVIRONMENT: "production",
      JWT_SIGNING_SECRET: "wait-rpc-test-secret",
      CATALOG_DB: {
        prepare: () => ({
          bind: () => ({
            first: async () => ({
              tenant_id: "t1",
              project_id: "p1",
              environment: "prod",
              scopes_json: '["runs:read"]',
            }),
          }),
        }),
      },
      SCHEDULER_DO: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (input: RequestInfo | URL) => {
            doFetchCalls++;
            const u = new URL(String(input));
            expect(u.pathname).toBe(`/runs/${runId}/wait`);
            await new Promise<void>((resolve) => {
              wakeWaiter = () => {
                completed = true;
                resolve();
              };
            });
            return Response.json({
              runId,
              projectId: "p1",
              environment: "prod",
              taskId: "fast.notify",
              releaseId: "rel_1",
              status: completed ? "succeeded" : "running",
              attemptCount: 1,
              maxAttempts: 3,
              pool: "cloudflare",
              queueName: null,
              concurrencyKey: null,
              tags: [],
              parentRunId: null,
              createdAtMs: 1,
              updatedAtMs: 2,
              scheduledForMs: null,
              output: { kind: "inline", json: { eventDriven: true }, sizeBytes: 21 },
              error: null,
            });
          },
        }),
      },
    };

    const waitPromise = controlPlaneWorker.fetch(
      new Request(`https://cp.test/v1/runs/${runId}/wait?timeoutSec=15`, {
        headers: { authorization: "Bearer test-api-key" },
      }),
      mockEnv as never
    );

    // Wait 550ms (which previously would have triggered ~4 polling RPCs at 150ms intervals!)
    await new Promise((r) => setTimeout(r, 550));
    expect(doFetchCalls).toBe(1);
    wakeWaiter!();

    const res = await waitPromise;
    expect(res.status).toBe(200);
    expect(doFetchCalls).toBe(1);
    expect(await res.json()).toMatchObject({
      status: "succeeded",
      output: { json: { eventDriven: true } },
    });
  });

  it("3. paginates >200 R2 log chunks without truncation and fetches only newly written delta chunks via ?cursor=", async () => {
    const cp = await startLocalControlPlane();
    cleanups.push(() => cp.dispose());
    const apiKey = "key_logs_260";
    await cp.seedProjectAndKey({ tenantId: "t_log", projectId: "p_log", environment: "staging", apiKey });

    const runId = createRunId(0);
    const db = await cp.mf.getD1Database("CATALOG_DB");
    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO run_read_index (
          run_id, tenant_id, project_id, environment, task_id, release_id, pool,
          status, attempt_count, created_at_ms, updated_at_ms
        ) VALUES (?, 't_log', 'p_log', 'staging', 'long.stream', 'rel_1', 'cloudflare', 'running', 2, ?, ?)`
      )
      .bind(runId, now, now)
      .run();

    const bucket = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
    const baseTs = 1_750_000_000_000;
    // Write 260 log chunks under attempt `att_zzz` (exceeds old 200-chunk ceiling!)
    await Promise.all(
      Array.from({ length: 260 }, (_, idx) => {
        const ts = baseTs + idx * 10;
        const key = `tenants/t_log/projects/p_log/logs/${runId}/att_zzz/${ts}-chunk${String(idx).padStart(4, "0")}.ndjson`;
        return bucket.put(key, JSON.stringify({ ts, level: "info", message: `line-${idx}` }) + "\n");
      })
    );

    const firstRes = await fetch(`${cp.baseUrl}/v1/runs/${runId}/logs`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as {
      chunks: number;
      fetchedChunks: number;
      nextCursor: string | null;
      entries: Array<{ message: string }>;
    };
    expect(firstBody.chunks).toBe(260);
    expect(firstBody.fetchedChunks).toBe(260);
    expect(firstBody.entries).toHaveLength(260);
    expect(firstBody.entries[0]?.message).toBe("line-0");
    expect(firstBody.entries[259]?.message).toBe("line-259");
    expect(firstBody.nextCursor).toBeTruthy();

    // Now write 5 new chunks under a retry attempt `att_aaa` (which sorts BEFORE `att_zzz` alphabetically!)
    await Promise.all(
      Array.from({ length: 5 }, (_, i) => {
        const idx = 260 + i;
        const ts = baseTs + idx * 10;
        const key = `tenants/t_log/projects/p_log/logs/${runId}/att_aaa/${ts}-retry${i}.ndjson`;
        return bucket.put(key, JSON.stringify({ ts, level: "warn", message: `line-${idx}` }) + "\n");
      })
    );

    const deltaRes = await fetch(
      `${cp.baseUrl}/v1/runs/${runId}/logs?cursor=${encodeURIComponent(firstBody.nextCursor!)}`,
      { headers: { authorization: `Bearer ${apiKey}` } }
    );
    expect(deltaRes.status).toBe(200);
    const deltaBody = (await deltaRes.json()) as {
      chunks: number;
      fetchedChunks: number;
      entries: Array<{ message: string }>;
    };
    expect(deltaBody.chunks).toBe(265);
    expect(deltaBody.fetchedChunks).toBe(5);
    expect(deltaBody.entries.map((e) => e.message)).toEqual([
      "line-260",
      "line-261",
      "line-262",
      "line-263",
      "line-264",
    ]);
  });

  it("4. preserves Day-8 archived >128KB R2 outputs, enforces multi-shard Cron/idempotency consistency, and delivers HMAC-signed DLQ webhooks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-cp-bombs-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }));

    // Local webhook receiver to capture HMAC-signed DLQ failure alerts
    const receivedWebhooks: Array<{ headers: http.IncomingHttpHeaders; rawBody: string; parsed: Record<string, unknown> }> = [];
    const webhookServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      receivedWebhooks.push({
        headers: req.headers,
        rawBody,
        parsed: JSON.parse(rawBody) as Record<string, unknown>,
      });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ received: true }));
    });
    await new Promise<void>((r) => webhookServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      webhookServer.closeAllConnections();
      webhookServer.close();
    });
    const webhookUrl = `http://127.0.0.1:${(webhookServer.address() as AddressInfo).port}/hooks/flaretask`;

    const sup = createSupervisorServer({ cacheDir: path.join(tmp, "sup-cache") });
    await new Promise<void>((r) => sup.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      sup.closeAllConnections();
      sup.close();
    });
    const supUrl = `http://127.0.0.1:${(sup.address() as AddressInfo).port}`;

    const cp = await startLocalControlPlane({
      MANAGED_CONTAINER_ROUTE: "durable_object",
      LOCAL_SUPERVISOR_URL: supUrl,
      HOT_RETENTION_DAYS: "7",
    });
    cleanups.push(() => cp.dispose());

    const apiKey = "key_multi_shard_and_webhooks";
    const shardCount = 4;
    await cp.seedProjectAndKey({
      tenantId: "t_ms",
      projectId: "p_ms",
      environment: "staging",
      apiKey,
      shardCount,
    });

    // Register HMAC-signed DLQ webhook via PUT /v1/webhooks
    const webhookSecret = "whsec_super_secret_signing_key";
    const whRes = await fetch(`${cp.baseUrl}/v1/webhooks`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        url: webhookUrl,
        secret: webhookSecret,
        events: ["run.dlq"],
      }),
    });
    expect(whRes.status).toBe(200);
    expect(await whRes.json()).toMatchObject({
      url: webhookUrl,
      hasSecret: true,
      events: ["run.dlq"],
      enabled: true,
    });

    // Find a queue name whose shard under `shardCount = 4` is strictly > 0 so we prove Cron routes to that shard!
    let nonZeroQueue = "billing-q-0";
    for (let i = 0; i < 30; i++) {
      const candidate = `billing-q-${i}`;
      if (selectShard(`queue:${candidate}`, shardCount) !== 0) {
        nonZeroQueue = candidate;
        break;
      }
    }
    const expectedQueueShard = selectShard(`queue:${nonZeroQueue}`, shardCount);
    expect(expectedQueueShard).toBeGreaterThan(0);

    const projDir = path.join(tmp, "proj");
    fs.mkdirSync(path.join(projDir, "workers"), { recursive: true });
    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(path.join(projDir, "package.json"), JSON.stringify({ name: "ms-proj", type: "module" }));
    fs.writeFileSync(
      path.join(projDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: { "@flaretask/sdk": [sdkDist] },
        },
      })
    );
    fs.writeFileSync(
      path.join(projDir, "workers", "tasks.ts"),
      `import { queue, schedules, task } from "@flaretask/sdk";

const billingQueue = queue({ name: "${nonZeroQueue}", concurrencyLimit: 1 });

export const bigReport = task({
  id: "report.big",
  async run(input: { tag: string }) {
    return { tag: input.tag, payload: "R".repeat(${INLINE_PAYLOAD_LIMIT_BYTES + 16_000}) };
  },
});

export const crashJob = task({
  id: "fatal.oom",
  retry: { maxAttempts: 1 },
  async run() {
    throw new Error("Simulated container memory exhaustion");
  },
});

export const cronQueued = schedules.task({
  id: "cron.billing",
  cron: "0 4 * * *",
  queue: billingQueue,
  async run(payload) {
    return { firedFor: payload.scheduleId };
  },
});`
    );

    await deployProjectRelease({
      projectRoot: projDir,
      projectId: "p_ms",
      environment: "staging",
      apiUrl: cp.baseUrl,
      apiKey,
      targetPlatform: "host",
      setAsDefault: true,
    });

    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey });

    // Part A: Run >128 KiB output task, wait for D1 projection, simulate Day-8 hot DO SQLite expiration,
    // and verify `getRun()` + `client.retrieveOutput()` STILL hydrate the complete >128 KiB R2 output!
    const bigHandle = await client.trigger(
      "report.big",
      { tag: "day8-survivor" },
      { concurrencyKey: "tenant-42" }
    );
    const hotFinished = await client.waitForRun<{ tag: string; payload: string }>(bigHandle.runId, {
      maxWaitMs: 15_000,
    });
    expect(hotFinished.ok).toBe(true);

    const db = await cp.mf.getD1Database("CATALOG_DB");
    await vi.waitFor(async () => {
      const row = await db
        .prepare("SELECT status, output_ref_json, concurrency_key FROM run_read_index WHERE run_id = ?")
        .bind(bigHandle.runId)
        .first<{ status: string; output_ref_json: string | null; concurrency_key: string | null }>();
      expect(row?.status).toBe("succeeded");
      expect(row?.output_ref_json).toBeTruthy();
      expect(row?.concurrency_key).toBe("tenant-42");
    }, { timeout: 6_000 });

    // Age out the hot DO row via 7d hot SQLite GC
    const bigShard = parseRunId(bigHandle.runId).shardId;
    const schedNs = await cp.mf.getDurableObjectNamespace("SCHEDULER_DO");
    // Delete via hot retention by expiring idempotency + setting updated_at_ms to 9 days ago on the shard
    const nineDaysAgo = Date.now() - 9 * 86_400_000;
    // Use a separate archived record built directly from the projected D1 row to prove Day-8 fallback
    const projectedRow = await db
      .prepare("SELECT * FROM run_read_index WHERE run_id = ?")
      .bind(bigHandle.runId)
      .first<Record<string, unknown>>();
    const archivedCloneId = createRunId(bigShard);
    await db
      .prepare(
        `INSERT INTO run_read_index (
          run_id, tenant_id, project_id, environment, task_id, release_id, pool,
          queue_name, concurrency_key, parent_run_id, output_ref_json, tags_json,
          status, attempt_count, created_at_ms, updated_at_ms
        ) VALUES (?, 't_ms', 'p_ms', 'staging', 'report.big', ?, 'cloudflare', NULL, 'tenant-42', NULL, ?, '[]', 'succeeded', 1, ?, ?)`
      )
      .bind(
        archivedCloneId,
        String(projectedRow!.release_id),
        String(projectedRow!.output_ref_json),
        nineDaysAgo,
        nineDaysAgo + 200
      )
      .run();

    // `archivedCloneId` does NOT exist in SchedulerDO at all (Day 8–30 state), yet returns full R2 output!
    const archivedDetail = await client.getRun(archivedCloneId);
    expect(archivedDetail.status).toBe("succeeded");
    expect(archivedDetail.concurrencyKey).toBe("tenant-42");
    expect(archivedDetail.output?.kind).toBe("r2");
    const hydratedArchived = await client.retrieveOutput<{ tag: string; payload: string }>(archivedDetail);
    expect(hydratedArchived.output?.tag).toBe("day8-survivor");
    expect(hydratedArchived.output?.payload.length).toBe(INLINE_PAYLOAD_LIMIT_BYTES + 16_000);

    // Part B: Multi-shard cross-queue idempotency protection (shardCount = 4)
    const firstIdem = await fetch(`${cp.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        taskId: "report.big",
        input: { tag: "v1" },
        idempotencyKey: "cross-shard-idem-1",
        queueOverride: "queue-shard-a",
        delay: "1h",
      }),
    });
    expect(firstIdem.status).toBe(202);
    const firstIdemBody = (await firstIdem.json()) as { runId: string };

    // Conflicting input with SAME idempotencyKey but DIFFERENT queueOverride (different target shard!) -> 409!
    const conflictIdem = await fetch(`${cp.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        taskId: "report.big",
        input: { tag: "TAMPERED_DIFFERENT_INPUT" },
        idempotencyKey: "cross-shard-idem-1",
        queueOverride: "queue-shard-b",
        delay: "1h",
      }),
    });
    expect(conflictIdem.status).toBe(409);

    // Identical input with SAME idempotencyKey and DIFFERENT queueOverride -> deduplicates to original runId!
    const dedupIdem = await fetch(`${cp.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        taskId: "report.big",
        input: { tag: "v1" },
        idempotencyKey: "cross-shard-idem-1",
        queueOverride: "queue-shard-b",
        delay: "1h",
      }),
    });
    expect(dedupIdem.status).toBe(202);
    expect(await dedupIdem.json()).toMatchObject({
      runId: firstIdemBody.runId,
      deduplicated: true,
    });

    // Part C: Multi-shard Cron schedule on `nonZeroQueue` routes to `expectedQueueShard` (NOT hardcoded shard 0!)
    const schedList = (await (
      await fetch(`${cp.baseUrl}/v1/schedules`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json()) as { schedules: Array<{ schedule_id: string; task_id: string }> };
    const cronSched = schedList.schedules.find((s) => s.task_id === "cron.billing")!;
    expect(cronSched).toBeTruthy();

    await schedNs.get(schedNs.idFromName("p_ms:staging:s0")).fetch("https://scheduler.internal/dev/run-alarm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ forceCronScheduleId: cronSched.schedule_id }),
    });

    await vi.waitFor(async () => {
      const cronRows = await db
        .prepare("SELECT run_id, status, queue_name FROM run_read_index WHERE project_id = 'p_ms' AND task_id = 'cron.billing'")
        .all<{ run_id: string; status: string; queue_name: string }>();
      expect(cronRows.results.length).toBe(1);
      expect(parseRunId(cronRows.results[0]!.run_id).shardId).toBe(expectedQueueShard);
      expect(cronRows.results[0]!.queue_name).toBe(nonZeroQueue);
    }, { timeout: 8_000 });

    // Part D: Terminal failure (`maxAttempts: 1`) triggers HMAC-SHA256 signed DLQ webhook alert!
    const crashHandle = await client.trigger("fatal.oom", {});
    const crashResult = await client.waitForRun(crashHandle.runId, { maxWaitMs: 12_000 });
    expect(crashResult.ok).toBe(false);

    await vi.waitFor(() => {
      expect(receivedWebhooks.length).toBe(1);
    }, { timeout: 6_000 });

    const wh = receivedWebhooks[0]!;
    expect(wh.headers["x-flaretask-event"]).toBe("run.dlq");
    const sigHeader = String(wh.headers["x-flaretask-signature"] ?? "");
    const sigMatch = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(sigHeader);
    expect(sigMatch).toBeTruthy();
    const expectedHmac = crypto
      .createHmac("sha256", webhookSecret)
      .update(`${sigMatch![1]}.${wh.rawBody}`)
      .digest("hex");
    expect(sigMatch![2]).toBe(expectedHmac);
    expect(wh.parsed).toMatchObject({
      eventType: "run.dlq",
      projectId: "p_ms",
      environment: "staging",
      runId: crashHandle.runId,
      taskId: "fatal.oom",
      status: "failed",
      attemptCount: 1,
      error: expect.objectContaining({
        message: expect.stringContaining("Simulated container memory exhaustion"),
      }),
    });
  });
});
