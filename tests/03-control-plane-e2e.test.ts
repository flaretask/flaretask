import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PoolToRunnerMessageSchema,
  type ExecutePayload,
  type PoolToRunnerMessage,
  type ReleaseManifest,
  type RunnerToPoolMessage,
} from "@flaretask/protocol";
import { createTasksClient } from "@flaretask/sdk";
import { DevPullRunner } from "../packages/cli/src/dev-runner.js";
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js";
import {
  startLocalControlPlane,
  type LocalControlPlaneHarness,
} from "./helpers/local-miniflare.js";

function makeManifest(params: {
  releaseId: string;
  projectId: string;
  environment: string;
  hashChar: string;
  pool: string;
  maxAttempts?: number;
}): ReleaseManifest {
  const h = params.hashChar.repeat(64);
  return {
    schemaVersion: 2,
    releaseId: params.releaseId,
    projectId: params.projectId,
    environment: params.environment,
    commitSha: `commit_${params.releaseId}`,
    taskContentHash: h,
    runtimeProfile: "node22-slim",
    runtimeImageDigest: `sha256:${h}`,
    codeBundle: { sha256: h, r2Key: `code/${params.releaseId}.tar.zst`, sizeBytes: 4096 },
    depsBundles: {
      "linux/amd64": { sha256: h, r2Key: `deps/amd64/${params.releaseId}.tar.zst`, sizeBytes: 32768 },
      "linux/arm64": { sha256: h, r2Key: `deps/arm64/${params.releaseId}.tar.zst`, sizeBytes: 32768 },
    },
    tasks: [
      {
        id: "invoice.generate",
        entrypoint: "workers/invoice.ts",
        exportName: "generateInvoice",
        runtime: "node22-slim",
        pool: params.pool,
        timeoutSec: 60,
        leaseDurationSec: 30,
        requiredCaps: [],
        retry: {
          maxAttempts: params.maxAttempts ?? 3,
          backoff: "fixed",
          initialDelayMs: 500,
          maxDelayMs: 1000,
          disconnectGraceSec: 0,
        },
      },
    ],
    schedules: [],
    createdAt: new Date().toISOString(),
  };
}

class TestWsRunner {
  readonly ws: WebSocket;
  readonly inbox: PoolToRunnerMessage[] = [];
  closedCode: number | null = null;
  private waiters: Array<{
    pred: (m: PoolToRunnerMessage) => boolean;
    resolve: (m: PoolToRunnerMessage) => void;
    reject: (e: Error) => void;
  }> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const msg = PoolToRunnerMessageSchema.parse(JSON.parse(String(ev.data)));
      const idx = this.waiters.findIndex((w) => w.pred(msg));
      if (idx !== -1) {
        const [w] = this.waiters.splice(idx, 1);
        w!.resolve(msg);
      } else {
        this.inbox.push(msg);
      }
    });
    ws.addEventListener("close", (ev) => {
      this.closedCode = ev.code;
      for (const w of this.waiters.splice(0)) {
        w.reject(new Error(`WebSocket closed (${ev.code}) while waiting`));
      }
    });
  }

  static async connect(wsUrl: string): Promise<TestWsRunner> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`WS connect failed: ${wsUrl}`)), {
        once: true,
      });
    });
    return new TestWsRunner(ws);
  }

  send(msg: RunnerToPoolMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  waitFor<T extends PoolToRunnerMessage["type"]>(
    type: T,
    timeoutMs = 5_000
  ): Promise<Extract<PoolToRunnerMessage, { type: T }>> {
    const existingIdx = this.inbox.findIndex((m) => m.type === type);
    if (existingIdx !== -1) {
      const [found] = this.inbox.splice(existingIdx, 1);
      return Promise.resolve(found as Extract<PoolToRunnerMessage, { type: T }>);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.resolve !== wrappedResolve);
        reject(new Error(`Timed out waiting for WSS message type "${type}"`));
      }, timeoutMs);
      const wrappedResolve = (m: PoolToRunnerMessage) => {
        clearTimeout(timer);
        resolve(m as Extract<PoolToRunnerMessage, { type: T }>);
      };
      this.waiters.push({
        pred: (m) => m.type === type,
        resolve: wrappedResolve,
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  close(): void {
    try {
      this.ws.close(1000, "test_done");
    } catch {
      // ignore
    }
  }
}

async function waitUntil<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 6_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Condition did not become true before timeout");
}

describe("03 · Control Plane E2E (100% Local Isolated Miniflare + SQLite DOs + D1 + R2 + Queues)", () => {
  let cp: LocalControlPlaneHarness;
  const API_KEY_A = "tp_test_key_project_a";
  const API_KEY_B = "tp_test_key_project_b";

  beforeEach(async () => {
    cp = await startLocalControlPlane();
    await cp.seedProjectAndKey({
      tenantId: "tenant_1",
      projectId: "proj_a",
      environment: "staging",
      apiKey: API_KEY_A,
    });
    await cp.seedProjectAndKey({
      tenantId: "tenant_1",
      projectId: "proj_b",
      environment: "staging",
      apiKey: API_KEY_B,
    });
    await cp.seedPoolAndRunner({
      poolId: "self-hosted:pool-1",
      tenantId: "tenant_1",
      kind: "self-hosted",
      allowedProjects: ["proj_a", "proj_b"],
      runnerId: "runner_a",
    });
    await cp.seedPoolAndRunner({
      poolId: "self-hosted:pool-1",
      tenantId: "tenant_1",
      kind: "self-hosted",
      allowedProjects: ["proj_a", "proj_b"],
      runnerId: "runner_b",
    });

    // Publish initial v1 ready release for proj_a and proj_b
    for (const [key, proj] of [
      [API_KEY_A, "proj_a"],
      [API_KEY_B, "proj_b"],
    ] as const) {
      const res = await fetch(`${cp.baseUrl}/v1/releases`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          manifest: makeManifest({
            releaseId: `rel_${proj}_v1`,
            projectId: proj,
            environment: "staging",
            hashChar: proj === "proj_a" ? "1" : "2",
            pool: "self-hosted:pool-1",
          }),
          status: "ready",
          setAsDefault: true,
        }),
      });
      expect(res.status).toBe(200);
    }
  });

  afterEach(async () => {
    await cp?.dispose();
  });

  it("E2E-1: Idempotent trigger deduplication survives release switch & rejects input conflict (409)", async () => {
    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey: API_KEY_A });
    const first = await client.trigger(
      "invoice.generate",
      { orderId: "ORD-IDEM-1" },
      { idempotencyKey: "idem-order-1" }
    );
    expect(first.deduplicated).toBe(false);
    expect(first.releaseId).toBe("rel_proj_a_v1");

    // Same key + same input -> returns original runId
    const second = await client.trigger(
      "invoice.generate",
      { orderId: "ORD-IDEM-1" },
      { idempotencyKey: "idem-order-1" }
    );
    expect(second.deduplicated).toBe(true);
    expect(second.runId).toBe(first.runId);
    expect(second.releaseId).toBe("rel_proj_a_v1");

    // Same key + DIFFERENT input -> 409 IDEMPOTENCY_CONFLICT
    const conflictRes = await fetch(`${cp.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({
        taskId: "invoice.generate",
        input: { orderId: "ORD-DIFFERENT" },
        idempotencyKey: "idem-order-1",
      }),
    });
    expect(conflictRes.status).toBe(409);
  });

  it("E2E-2: Claim-Check automatically offloads >128 KiB payload to R2 instead of bloating DO SQLite", async () => {
    const hugeText = "X".repeat(150 * 1024);
    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey: API_KEY_A });
    const triggered = await client.trigger("invoice.generate", { blob: hugeText });

    const r2 = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
    const listed = await r2.list({ prefix: "tenants/tenant_1/projects/proj_a/inputs/" });
    expect(listed.objects.length).toBeGreaterThanOrEqual(1);
    expect(listed.objects[0]!.size).toBeGreaterThan(150 * 1024);
    expect(triggered.runId).toMatch(/^run_s0_/);
  });

  it("E2E-3: Vercel strict-with-grace holds run in waiting_release until ready; draining release returns 410", async () => {
    // Register a `building` release (v_grace)
    await fetch(`${cp.baseUrl}/v1/releases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({
        manifest: makeManifest({
          releaseId: "rel_proj_a_building",
          projectId: "proj_a",
          environment: "staging",
          hashChar: "3",
          pool: "self-hosted:pool-1",
        }),
        status: "building",
      }),
    });

    // Strict mode -> fails fast with 409 RELEASE_NOT_READY
    const strictRes = await fetch(`${cp.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({
        taskId: "invoice.generate",
        input: { orderId: "ORD-STRICT" },
        preferredReleaseId: "rel_proj_a_building",
        releaseMode: "strict",
      }),
    });
    expect(strictRes.status).toBe(409);

    // strict-with-grace -> accepts into waiting_release instead of crashing production site
    const graceRes = await fetch(`${cp.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({
        taskId: "invoice.generate",
        input: { orderId: "ORD-GRACE" },
        preferredReleaseId: "rel_proj_a_building",
        releaseMode: "strict-with-grace",
      }),
    });
    expect(graceRes.status).toBe(202);
    const graceBody = (await graceRes.json()) as { runId: string; status: string };
    expect(graceBody.status).toBe("waiting_release");

    // Promote release to `ready` -> automatically transitions waiting_release run to `queued`!
    await fetch(`${cp.baseUrl}/v1/releases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({
        manifest: makeManifest({
          releaseId: "rel_proj_a_building",
          projectId: "proj_a",
          environment: "staging",
          hashChar: "3",
          pool: "self-hosted:pool-1",
        }),
        status: "ready",
      }),
    });

    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey: API_KEY_A });
    const afterReady = await client.getRun(graceBody.runId);
    expect(afterReady.status).toBe("queued");

    // Two-phase Tombstone GC: drain release -> reports activeRefCount >= 1 & rejects new triggers with 410
    const drainRes = await fetch(`${cp.baseUrl}/v1/releases/rel_proj_a_building/drain`, {
      method: "POST",
      headers: { authorization: `Bearer ${API_KEY_A}` },
    });
    const drainData = (await drainRes.json()) as { status: string; activeRefCount: number };
    expect(drainData.status).toBe("draining");
    expect(drainData.activeRefCount).toBeGreaterThanOrEqual(1);

    const postDrainRes = await fetch(`${cp.baseUrl}/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({
        taskId: "invoice.generate",
        input: { orderId: "ORD-AFTER-DRAIN" },
        preferredReleaseId: "rel_proj_a_building",
        releaseMode: "strict-with-grace",
      }),
    });
    expect(postDrainRes.status).toBe(410);
  });

  it("E2E-4 + E2E-5: Pull WSS lifecycle, R42 Fencing Token anti-split-brain, anti-IDOR public JWT, logs to R2, and Outbox -> Read Index", async () => {
    // Use a dedicated fresh pool for deterministic R42 test
    const pool = "self-hosted:pool-r42";
    await cp.seedPoolAndRunner({
      poolId: pool,
      tenantId: "tenant_1",
      kind: "self-hosted",
      allowedProjects: ["proj_a"],
      runnerId: "runner_r42_a",
    });
    await cp.seedPoolAndRunner({
      poolId: pool,
      tenantId: "tenant_1",
      kind: "self-hosted",
      allowedProjects: ["proj_a"],
      runnerId: "runner_r42_b",
    });

    await fetch(`${cp.baseUrl}/v1/releases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({
        manifest: makeManifest({
          releaseId: "rel_r42_v1",
          projectId: "proj_a",
          environment: "staging",
          hashChar: "4",
          pool,
        }),
        status: "ready",
        setAsDefault: true,
      }),
    });

    // Connect Runner A over real WSS to PoolDO
    const runnerA = await TestWsRunner.connect(
      `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent(pool)}/connect?runnerId=runner_r42_a`
    );
    runnerA.send({
      type: "register",
      runnerId: "runner_r42_a",
      runnerKind: "self-hosted",
      sessionId: "sess_a1",
      protocolVersion: 2,
      arch: "linux/amd64",
      totalSlots: 1,
      capabilities: [],
    });
    await runnerA.waitFor("registered");

    // Trigger R42 on v1 with a runId-scoped browser read token
    const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey: API_KEY_A });
    const triggered = await client.trigger(
      "invoice.generate",
      { orderId: "R42" },
      { idempotencyKey: "idem-r42", issuePublicReadToken: { ttlSec: 600 } }
    );
    expect(triggered.releaseId).toBe("rel_r42_v1");
    expect(triggered.publicAccessToken).toBeTruthy();

    // Runner A receives Attempt 1 (L1, pinned to rel_r42_v1)
    const exec1 = (await runnerA.waitFor("execute")).payload;
    expect(exec1.runId).toBe(triggered.runId);
    expect(exec1.releaseId).toBe("rel_r42_v1");
    expect(exec1.attemptNumber).toBe(1);

    // Runner A acks, heartbeats, commits durable step, and ingests logs directly to R2
    runnerA.send({
      type: "ack",
      runId: exec1.runId,
      attemptId: exec1.attemptId,
      leaseId: exec1.leaseId,
      slotId: exec1.slotId,
    });
    runnerA.send({
      type: "heartbeatBatch",
      runnerId: "runner_r42_a",
      sessionId: "sess_a1",
      leases: [{ runId: exec1.runId, attemptId: exec1.attemptId, leaseId: exec1.leaseId, progressPct: 50 }],
    });
    const hbRes = await runnerA.waitFor("heartbeatResult");
    expect(hbRes.results[0]?.valid).toBe(true);

    runnerA.send({
      type: "stepCommit",
      runId: exec1.runId,
      attemptId: exec1.attemptId,
      leaseId: exec1.leaseId,
      stepKey: "step-calc",
      output: { kind: "inline", json: { taxRate: 0.08 }, sizeBytes: 16 },
    });

    // Independent Log Ingest writes NDJSON straight to R2 + rejects mismatched runId
    const logOk = await fetch(`${cp.baseUrl}/v1/logs/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${exec1.attemptToken}`,
      },
      body: JSON.stringify({
        runId: exec1.runId,
        attemptId: exec1.attemptId,
        entries: [{ ts: Date.now(), stream: "sdk", level: "info", message: "R42 half done" }],
      }),
    });
    expect(logOk.status).toBe(202);
    const logJson = (await logOk.json()) as { key: string };
    const r2 = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
    const logObj = await r2.get(logJson.key);
    expect(await logObj?.text()).toContain("R42 half done");

    const logBadScope = await fetch(`${cp.baseUrl}/v1/logs/ingest`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${exec1.attemptToken}`,
      },
      body: JSON.stringify({
        runId: "run_s0_ffffffffffff",
        attemptId: exec1.attemptId,
        entries: [{ ts: Date.now(), stream: "sdk", level: "info", message: "forged" }],
      }),
    });
    expect(logBadScope.status).toBe(403);

    // Publish v2 as new default while R42 is running on Runner A
    await fetch(`${cp.baseUrl}/v1/releases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({
        manifest: makeManifest({
          releaseId: "rel_r42_v2",
          projectId: "proj_a",
          environment: "staging",
          hashChar: "5",
          pool,
        }),
        status: "ready",
        setAsDefault: true,
      }),
    });

    // Simulate Runner A going offline -> L1 expires -> retry_wait -> re-queued STILL on rel_r42_v1!
    runnerA.close();
    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({ forceExpireRunId: triggered.runId }),
    });
    expect((await client.getRun(triggered.runId)).status).toBe("retry_wait");

    // Connect Runner B and fire retry alarm
    const runnerB = await TestWsRunner.connect(
      `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent(pool)}/connect?runnerId=runner_r42_b`
    );
    runnerB.send({
      type: "register",
      runnerId: "runner_r42_b",
      runnerKind: "self-hosted",
      sessionId: "sess_b1",
      protocolVersion: 2,
      arch: "linux/arm64",
      totalSlots: 1,
      capabilities: [],
    });
    await runnerB.waitFor("registered");

    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({ forceImmediateRetryRunId: triggered.runId }),
    });

    const exec2: ExecutePayload = (await runnerB.waitFor("execute")).payload;
    expect(exec2.runId).toBe(triggered.runId);
    expect(exec2.attemptNumber).toBe(2);
    expect(exec2.leaseId).not.toBe(exec1.leaseId);
    // CRITICAL INVARIANT: Version remains pinned to v1 even though default switched to v2!
    expect(exec2.releaseId).toBe("rel_r42_v1");
    // Durable step committed by Attempt 1 is replayed to Attempt 2!
    expect(exec2.completedSteps["step-calc"]).toEqual({
      kind: "inline",
      json: { taxRate: 0.08 },
      sizeBytes: 16,
    });

    // Runner B completes L2 successfully
    runnerB.send({
      type: "ack",
      runId: exec2.runId,
      attemptId: exec2.attemptId,
      leaseId: exec2.leaseId,
      slotId: exec2.slotId,
    });
    runnerB.send({
      type: "complete",
      runId: exec2.runId,
      attemptId: exec2.attemptId,
      leaseId: exec2.leaseId,
      slotId: exec2.slotId,
      ok: true,
      output: { kind: "inline", json: { total: "37.20", version: "v1" }, sizeBytes: 34 },
    });
    const ackB = await runnerB.waitFor("completeAck");
    expect(ackB.accepted).toBe(true);

    // Runner A reconnects late and attempts to overwrite result with stale L1!
    const staleComplete = await fetch(`${cp.baseUrl}/v1/attempts/complete`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${exec1.attemptToken}`,
      },
      body: JSON.stringify({
        ok: true,
        output: { kind: "inline", json: { total: "9999.99", stale: true }, sizeBytes: 35 },
      }),
    });
    expect(staleComplete.status).toBe(409);

    // Anti-IDOR check: publicAccessToken reads THIS runId, fails on other runIds and mutations
    const readViaPublic = await client.getRun(triggered.runId, {
      publicAccessToken: triggered.publicAccessToken,
    });
    expect(readViaPublic.status).toBe("succeeded");
    expect(readViaPublic.output).toEqual({
      kind: "inline",
      json: { total: "37.20", version: "v1" },
      sizeBytes: 34,
    });

    const idorAttempt = await fetch(`${cp.baseUrl}/v1/runs/run_s0_other0000000`, {
      headers: { authorization: `Bearer ${triggered.publicAccessToken}` },
    });
    expect(idorAttempt.status).toBe(403);

    const mutateAttempt = await fetch(`${cp.baseUrl}/v1/runs/${triggered.runId}/cancel`, {
      method: "POST",
      headers: { authorization: `Bearer ${triggered.publicAccessToken}` },
    });
    expect(mutateAttempt.status).toBe(403);

    // Flush Outbox -> Queue -> verify D1 async read index reflects `succeeded`!
    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY_A}` },
      body: JSON.stringify({}),
    });
    const indexedRow = await waitUntil(async () => {
      const res = await fetch(`${cp.baseUrl}/v1/runs?status=succeeded`, {
        headers: { authorization: `Bearer ${API_KEY_A}` },
      });
      const data = (await res.json()) as { runs: Array<{ run_id: string; status: string }> };
      return data.runs.find((r) => r.run_id === triggered.runId);
    });
    expect(indexedRow.status).toBe("succeeded");

    runnerB.close();
  });

  it("E2E-6 + E2E-7: Multi-project fair PoolDO scheduling, instant WSS revoke kick, in-flight cancel & DLQ", async () => {
    const pool = "self-hosted:pool-fair";
    await cp.seedPoolAndRunner({
      poolId: pool,
      tenantId: "tenant_1",
      kind: "self-hosted",
      allowedProjects: ["proj_a", "proj_b"],
      runnerId: "runner_fair_1",
    });

    // Release on pool-fair with maxAttempts=1 for DLQ check
    for (const [key, proj] of [
      [API_KEY_A, "proj_a"],
      [API_KEY_B, "proj_b"],
    ] as const) {
      await fetch(`${cp.baseUrl}/v1/releases`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          manifest: makeManifest({
            releaseId: `rel_${proj}_fair`,
            projectId: proj,
            environment: "staging",
            hashChar: proj === "proj_a" ? "6" : "7",
            pool,
            maxAttempts: 1,
          }),
          status: "ready",
          setAsDefault: true,
        }),
      });
    }

    const clientA = createTasksClient({ apiUrl: cp.baseUrl, apiKey: API_KEY_A });
    const clientB = createTasksClient({ apiUrl: cp.baseUrl, apiKey: API_KEY_B });

    // Flood 3 runs from Project A BEFORE 2 runs from Project B
    await clientA.trigger("invoice.generate", { n: 1 });
    await clientA.trigger("invoice.generate", { n: 2 });
    await clientA.trigger("invoice.generate", { n: 3 });
    await clientB.trigger("invoice.generate", { n: 1 });
    await clientB.trigger("invoice.generate", { n: 2 });

    // Connect 1-slot runner -> verify Project B is NOT starved (scheduled within first 2 dispatches!)
    const runner = await TestWsRunner.connect(
      `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent(pool)}/connect?runnerId=runner_fair_1`
    );
    runner.send({
      type: "register",
      runnerId: "runner_fair_1",
      runnerKind: "self-hosted",
      sessionId: "sess_fair",
      protocolVersion: 2,
      arch: "linux/amd64",
      totalSlots: 1,
      capabilities: [],
    });
    await runner.waitFor("registered");

    const firstExec = (await runner.waitFor("execute")).payload;
    // Fail Attempt 1 on a maxAttempts=1 task -> immediately enters terminal failed + DLQ!
    runner.send({
      type: "ack",
      runId: firstExec.runId,
      attemptId: firstExec.attemptId,
      leaseId: firstExec.leaseId,
      slotId: firstExec.slotId,
    });
    runner.send({
      type: "complete",
      runId: firstExec.runId,
      attemptId: firstExec.attemptId,
      leaseId: firstExec.leaseId,
      slotId: firstExec.slotId,
      ok: false,
      error: { code: "GPU_OOM", message: "Out of VRAM", retryable: true },
    });
    await runner.waitFor("completeAck");

    const secondExec = (await runner.waitFor("execute")).payload;
    // Fair queueing guarantees the second dispatch comes from the OTHER project!
    expect(secondExec.projectId).not.toBe(firstExec.projectId);

    // Cancel secondExec in-flight -> PoolDO forwards cancel over WSS -> late complete rejected!
    runner.send({
      type: "ack",
      runId: secondExec.runId,
      attemptId: secondExec.attemptId,
      leaseId: secondExec.leaseId,
      slotId: secondExec.slotId,
    });
    const cancelClient = secondExec.projectId === "proj_a" ? clientA : clientB;
    await cancelClient.cancelRun(secondExec.runId);
    const cancelFrame = await runner.waitFor("cancel");
    expect(cancelFrame.attemptId).toBe(secondExec.attemptId);

    runner.send({
      type: "cancelAck",
      runId: secondExec.runId,
      attemptId: secondExec.attemptId,
      leaseId: secondExec.leaseId,
      slotId: secondExec.slotId,
      terminated: true,
    });
    await waitUntil(async () => {
      const detail = await cancelClient.getRun(secondExec.runId);
      return detail.status === "cancelled" ? detail : null;
    });

    // Verify DLQ entry created for maxAttempts=1 failure
    const failedKey = firstExec.projectId === "proj_a" ? API_KEY_A : API_KEY_B;
    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${failedKey}` },
      body: JSON.stringify({}),
    });
    const db = await cp.mf.getD1Database("CATALOG_DB");
    const dlqRow = await waitUntil(async () => {
      return db
        .prepare(`SELECT * FROM dlq_entries WHERE run_id = ?`)
        .bind(firstExec.runId)
        .first<{ run_id: string; error_code: string }>();
    });
    expect(dlqRow.error_code).toBe("GPU_OOM");

    // Instant credential revocation kicks live hibernated WSS immediately!
    const revokeRes = await fetch(
      `${cp.baseUrl}/v1/pools/${encodeURIComponent(pool)}/runners/runner_fair_1/revoke`,
      { method: "POST" }
    );
    expect(revokeRes.status).toBe(200);
    const kickFrame = await runner.waitFor("kick");
    expect(kickFrame.reason).toBe("revoked_by_admin");
  });

  it("E2E-8: Full Managed Push loop (Gateway -> SchedulerDO -> InstanceDO -> RuntimeSupervisor -> Isolated Child -> Callback -> Succeeded)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-managed-e2e-"));
    const taskEntry = path.join(tmp, "invoice-task.mjs");
    fs.writeFileSync(
      taskEntry,
      `export const generateInvoice = {
        __kind: "task_platform_task",
        id: "invoice.generate",
        async run(input, ctx) {
          ctx.logger.info("Managed container rendering invoice", { orderId: input.orderId });
          return {
            invoiceNumber: "INV-" + input.orderId,
            total: ((input.subtotalCents * 1.1) / 100).toFixed(2),
            managed: true,
          };
        }
      };`
    );

    const supServer = createSupervisorServer({ cacheDir: path.join(tmp, "cache") });
    await new Promise<void>((resolve) => supServer.listen(0, "127.0.0.1", resolve));
    const supPort = (supServer.address() as AddressInfo).port;

    const http = await import("node:http");
    let targetBaseUrl = "";
    const callbackProxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        try {
          const upstream = await fetch(`${targetBaseUrl}${req.url}`, {
            method: req.method,
            headers: {
              "content-type": req.headers["content-type"] ?? "application/json",
              authorization: req.headers["authorization"] ?? "",
            },
            body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
          });
          res.writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") ?? "application/json",
          });
          res.end(await upstream.text());
        } catch (err) {
          res.writeHead(502);
          res.end(String(err));
        }
      });
    });
    await new Promise<void>((resolve) => callbackProxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = (callbackProxy.address() as AddressInfo).port;

    const liveCp = await startLocalControlPlane({
      LOCAL_SUPERVISOR_URL: `http://127.0.0.1:${supPort}`,
      LOCAL_SUPERVISOR_ENTRY_PATH: taskEntry,
      CONTROL_PLANE_CALLBACK_URL: `http://127.0.0.1:${proxyPort}`,
    });
    targetBaseUrl = liveCp.baseUrl;

    try {
      const key = "tp_managed_key";
      await liveCp.seedProjectAndKey({
        tenantId: "tenant_m",
        projectId: "proj_m",
        environment: "staging",
        apiKey: key,
        primaryRegion: "enam",
      });

      await fetch(`${liveCp.baseUrl}/v1/releases`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          manifest: makeManifest({
            releaseId: "rel_managed_v1",
            projectId: "proj_m",
            environment: "staging",
            hashChar: "9",
            pool: "cloudflare",
          }),
          status: "ready",
          setAsDefault: true,
        }),
      });

      const client = createTasksClient({ apiUrl: liveCp.baseUrl, apiKey: key });
      const trig = await client.trigger("invoice.generate", {
        orderId: "M-88",
        subtotalCents: 10000,
      });

      const finished = await waitUntil(async () => {
        const d = await client.getRun(trig.runId);
        return d.status === "succeeded" ? d : null;
      }, 8_000);

      expect(finished.status).toBe("succeeded");
      expect(finished.output).toEqual({
        kind: "inline",
        json: { invoiceNumber: "INV-M-88", total: "110.00", managed: true },
        sizeBytes: Buffer.byteLength(
          JSON.stringify({ invoiceNumber: "INV-M-88", total: "110.00", managed: true }),
          "utf8"
        ),
      });

      // Verify child stdout logs were streamed directly to R2!
      const r2 = await liveCp.mf.getR2Bucket("ARTIFACTS_BUCKET");
      const logFiles = await r2.list({ prefix: `tenants/tenant_m/projects/proj_m/logs/${trig.runId}/` });
      expect(logFiles.objects.length).toBeGreaterThanOrEqual(1);
    } finally {
      await liveCp.dispose();
      callbackProxy.close();
      supServer.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("E2E-9: Real `cli dev` DevPullRunner executes examples/nextjs-invoice (reusing @/lib/invoice) end-to-end over WSS", async () => {
    const devPool = "dev:local-invoice";
    const devKey = "tp_dev_local_key";
    await cp.seedProjectAndKey({
      tenantId: "tenant_dev",
      projectId: "proj_invoice_dev",
      environment: "dev-alice",
      apiKey: devKey,
    });
    await cp.seedPoolAndRunner({
      poolId: devPool,
      tenantId: "tenant_dev",
      kind: "dev",
      allowedProjects: ["proj_invoice_dev"],
      runnerId: "dev_placeholder",
    });

    await fetch(`${cp.baseUrl}/v1/releases`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${devKey}` },
      body: JSON.stringify({
        manifest: makeManifest({
          releaseId: "rel_dev_local",
          projectId: "proj_invoice_dev",
          environment: "dev-alice",
          hashChar: "d",
          pool: devPool,
        }),
        status: "ready",
        setAsDefault: true,
      }),
    });

    const devRunner = new DevPullRunner({
      projectRoot: path.resolve(process.cwd(), "examples/nextjs-invoice"),
      controlPlaneWsUrl: `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent(devPool)}/connect`,
      devToken: "dev-session-token",
      projectId: "proj_invoice_dev",
      environment: "dev-alice",
      slots: 2,
    });

    try {
      await devRunner.start();
      await new Promise((r) => setTimeout(r, 200));

      const client = createTasksClient({ apiUrl: cp.baseUrl, apiKey: devKey });
      const trig = await client.trigger(
        "invoice.generate",
        { orderId: "DEV-101", customerId: "cust_9", subtotalCents: 3500, taxRate: 0.06 },
        { idempotencyKey: "idem-dev-101" }
      );

      const completed = await waitUntil(async () => {
        const d = await client.getRun(trig.runId);
        return d.status === "succeeded" || d.status === "failed" ? d : null;
      }, 12_000);

      expect(completed.status).toBe("succeeded");
      expect(completed.output).toMatchObject({
        kind: "inline",
        json: {
          invoiceNumber: "INV-DEV-101",
          totalCents: 3710,
          idempotencyKey: "idem-dev-101",
        },
      });

      // Verify `cli dev` also uploaded the real generated artifact into R2!
      const devArtsRes = await fetch(`${cp.baseUrl}/v1/runs/${trig.runId}/artifacts`, {
        headers: { authorization: `Bearer ${devKey}` },
      });
      const devArts = (await devArtsRes.json()) as {
        artifacts: Array<{ name: string; downloadUrl: string }>;
      };
      expect(devArts.artifacts.some((a) => a.name === "INV-DEV-101.pdf")).toBe(true);
    } finally {
      devRunner.stop();
    }
  });
});
