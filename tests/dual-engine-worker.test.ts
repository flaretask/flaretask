import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createTasksClient } from "@flaretask/sdk";
import { buildProjectRelease } from "../packages/cli/src/builder.js";
import { publishBuiltRelease } from "../packages/cli/src/deployer.js";
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js";
import { ManagedInstanceDO } from "../apps/control-plane/src/do/instance-do.js";
import { startLocalControlPlane, type LocalControlPlaneHarness } from "./helpers/local-miniflare.js";

const resolveFromRepo = createRequire(import.meta.url).resolve;
const sdkImport = JSON.stringify(resolveFromRepo("@flaretask/sdk").replaceAll("\\", "/"));
const zodImport = JSON.stringify(resolveFromRepo("zod").replaceAll("\\", "/"));

function createTempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ft-dual-engine-"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dual-engine-fixture", private: true, type: "module" }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

describe("Dual-Engine Cloudflare Architecture (Workers V8 Isolate + Containers)", () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("auto-routes I/O tasks to Cloudflare Workers and Node/native/long tasks to Containers, and enforces explicit worker checks", async () => {
    const projectRoot = createTempProject({
      "task.config.ts": `
        import { defineConfig } from ${sdkImport};
        export default defineConfig({
          dirs: ["./workers"],
          runtime: "auto",
          containerRuntime: "node24-slim",
        });
      `,
      "workers/io-email.ts": `
        import { logger, schemaTask } from ${sdkImport};
        import { z } from ${zodImport};
        export const sendEmail = schemaTask({
          id: "io.email",
          schema: z.object({ to: z.string() }),
          async run(input) {
            logger.info("Sending email via Worker", { to: input.to });
            return { sentTo: input.to, secret: process.env.API_SECRET ?? null };
          },
        });
      `,
      "workers/heavy-proc.ts": `
        import { execFileSync } from "node:child_process";
        import { task } from ${sdkImport};
        export const procProbe = task({
          id: "heavy.proc",
          async run() {
            return { nodeVer: execFileSync(process.execPath, ["-v"], { encoding: "utf8" }).trim() };
          },
        });
      `,
      "workers/long-crawler.ts": `
        import { task } from ${sdkImport};
        export const longCrawler = task({
          id: "heavy.long-crawler",
          maxDuration: "2h",
          async run() { return { done: true }; },
        });
      `,
      "workers/prod-only-cron.ts": `
        import { schedules } from ${sdkImport};
        export const prodCron = schedules.task({
          id: "cron.prod-only",
          cron: { pattern: "*/5 * * * *", timezone: "UTC", environments: ["PRODUCTION"] },
          circuitBreaker: { maxConsecutiveFailures: 2 },
          async run() { return { ok: true }; },
        });
      `,
    });
    tempDirs.push(projectRoot);

    // 1. Build for staging: prod-only cron should be disabled!
    const stagingBuild = await buildProjectRelease({
      projectRoot,
      projectId: "proj_dual",
      environment: "staging",
    });

    const byId = new Map(stagingBuild.manifest.tasks.map((t) => [t.id, t]));
    expect(byId.get("io.email")?.runtime).toBe("worker");
    expect(byId.get("io.email")?.machine).toBe("io");
    expect(byId.get("io.email")?.executionReason).toContain("auto:worker");

    expect(byId.get("cron.prod-only")?.runtime).toBe("worker");
    expect(stagingBuild.manifest.schedules[0]?.enabled).toBe(false);
    expect(stagingBuild.manifest.schedules[0]?.circuitBreaker).toEqual({ maxConsecutiveFailures: 2 });

    expect(byId.get("heavy.proc")?.runtime).toBe("node24-slim");
    expect(byId.get("heavy.proc")?.executionReason).toContain("node:child_process");

    expect(byId.get("heavy.long-crawler")?.runtime).toBe("node24-slim");
    expect(byId.get("heavy.long-crawler")?.executionReason).toContain("maxDuration");

    expect(stagingBuild.manifest.workerBundle?.format).toBe("mjs");
    expect(stagingBuild.workerBundleBuffer?.byteLength).toBeGreaterThan(1000);

    // 2. Build for production: prod-only cron should be enabled!
    const prodBuild = await buildProjectRelease({
      projectRoot,
      projectId: "proj_dual",
      environment: "production",
    });
    expect(prodBuild.manifest.schedules[0]?.enabled).toBe(true);

    // 3. Explicit runtime: "worker" on a task using node:child_process must fail fast
    const badRoot = createTempProject({
      "workers/bad-worker.ts": `
        import { execFileSync } from "node:child_process";
        import { task } from ${sdkImport};
        export const bad = task({
          id: "bad.worker",
          runtime: "worker",
          async run() { return String(execFileSync("echo", ["hi"])); },
        });
      `,
    });
    tempDirs.push(badRoot);
    await expect(
      buildProjectRelease({ projectRoot: badRoot, projectId: "proj_bad", environment: "production" })
    ).rejects.toThrow(/node:child_process/);
  }, 30_000);

  it("executes I/O tasks and continueAsNew workflows natively in real workerd Companion Worker (0 Container calls) while Container tasks hit Supervisor, plus fallback & circuit breaker", async () => {
    const projectRoot = createTempProject({
      "task.config.ts": `
        import { defineConfig } from ${sdkImport};
        export default defineConfig({
          dirs: ["./workers"],
          runtime: "auto",
          containerRuntime: "node24-slim",
        });
      `,
      "workers/io-tasks.ts": `
        import { AbortTaskRunError, logger, schemaTask, schedules, workflow } from ${sdkImport};
        import { z } from ${zodImport};

        export const ioEcho = schemaTask({
          id: "io.echo",
          schema: z.object({ name: z.string(), big: z.boolean().optional() }),
          async onStartAttempt({ payload }) {
            logger.info("Starting Worker attempt", { name: payload.name });
          },
          async run(input) {
            logger.info("Inside native Cloudflare Worker", { hasSecret: Boolean(process.env.WORKER_API_SECRET) });
            return {
              greeting: "Hello " + input.name,
              secret: process.env.WORKER_API_SECRET ?? null,
              blob: input.big ? "x".repeat(160_000) : undefined,
            };
          },
        });

        export const ioBatchFlow = workflow({
          id: "io.batch-continue",
          async run(input: { cursor: number; sum: number }, ctx) {
            const batchSum = await ctx.step("batch-" + input.cursor, () => input.cursor * 10 + 5);
            const nextSum = input.sum + batchSum;
            if (input.cursor < 2) {
              return ctx.continueAsNew({ cursor: input.cursor + 1, sum: nextSum });
            }
            return { done: true, total: nextSum };
          },
        });

        export const failingCron = schedules.task({
          id: "io.failing-cron",
          cron: "* * * * *",
          retry: { maxAttempts: 1 },
          circuitBreaker: { maxConsecutiveFailures: 2 },
          async run() {
            throw new AbortTaskRunError("Upstream down");
          },
        });
      `,
      "workers/container-task.ts": `
        import { execFileSync } from "node:child_process";
        import { task } from ${sdkImport};
        export const containerProc = task({
          id: "container.proc",
          async run(input: { tag: string }) {
            const nodeVer = execFileSync(process.execPath, ["-v"], { encoding: "utf8" }).trim();
            return { tag: input.tag, hasNode: nodeVer.startsWith("v"), engine: "container" };
          },
        });
      `,
    });
    tempDirs.push(projectRoot);

    const built = await buildProjectRelease({
      projectRoot,
      projectId: "proj_dual_e2e",
      environment: "production",
    });
    expect(built.workerBundleBuffer).toBeDefined();
    expect(built.manifest.workerBundle).toBeDefined();

    // Count how many times the Container Supervisor /execute endpoint is hit!
    let containerExecuteHits = 0;
    const supervisorCache = fs.mkdtempSync(path.join(os.tmpdir(), "ft-dual-sup-"));
    tempDirs.push(supervisorCache);
    const rawSupervisor: Server = createSupervisorServer({ cacheDir: supervisorCache });
    rawSupervisor.on("request", (req) => {
      if (req.method === "POST" && req.url === "/execute") {
        containerExecuteHits++;
      }
    });
    await new Promise<void>((resolve) => rawSupervisor.listen(0, "127.0.0.1", resolve));
    const supPort = (rawSupervisor.address() as AddressInfo).port;

    let cp: LocalControlPlaneHarness | undefined;
    try {
      cp = await startLocalControlPlane(
        {
          LOCAL_SUPERVISOR_URL: `http://127.0.0.1:${supPort}`,
          ADAPTIVE_IDLE_SLEEP_SEC: "10",
        },
        {
          scriptCode: built.workerBundleBuffer!.toString("utf8"),
          workerSha256: built.manifest.workerBundle!.sha256,
        }
      );

      const apiKey = "dual-e2e-secret-key";
      await cp.seedProjectAndKey({
        tenantId: "tenant_dual",
        projectId: "proj_dual_e2e",
        environment: "production",
        apiKey,
      });

      // Store encrypted secret in D1 Vault
      const secRes = await fetch(`${cp.baseUrl}/v1/secrets/WORKER_API_SECRET`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ value: "s3cr3t-v8-isolate" }),
      });
      expect(secRes.ok).toBe(true);

      // Publish release (uploads codeBundle + workerBundle .mjs + depsBundle)
      const deployed = await publishBuiltRelease(built, {
        apiUrl: cp.baseUrl,
        apiKey,
        setAsDefault: true,
      });
      expect(deployed.manifest.workerBundle?.r2Key).toMatch(/bundles\/worker\/[a-f0-9]{64}\.mjs$/);

      const client = createTasksClient({
        apiUrl: cp.baseUrl,
        apiKey,
        preferredReleaseId: deployed.releaseId,
        defaultReleaseMode: "strict",
      });

      // 1. Run pure I/O task -> must run inside REAL workerd Companion Worker with 0 Container calls!
      const echoResult = await client.triggerAndWait<{ name: string }, { greeting: string; secret: string | null }>(
        "io.echo",
        { name: "Cloudflare" },
        { maxWaitMs: 15_000 }
      );
      expect(echoResult.ok).toBe(true);
      if (echoResult.ok) {
        expect(echoResult.output).toEqual({
          greeting: "Hello Cloudflare",
          secret: "s3cr3t-v8-isolate",
        });
      }
      expect(containerExecuteHits).toBe(0);

      // Verify structured logs flushed from Worker Executor to R2
      const logsRes = await fetch(`${cp.baseUrl}/v1/runs/${encodeURIComponent(echoResult.runId)}/logs`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(logsRes.ok).toBe(true);
      const logsBody = (await logsRes.json()) as { entries: Array<{ message: string }> };
      expect(logsBody.entries.some((e) => e.message.includes("Inside native Cloudflare Worker"))).toBe(true);

      // 2. Run >128 KiB output task on Worker -> R2 Claim-Check upload & SHA-256 hydration!
      const bigResult = await client.triggerAndWait<{ name: string; big: boolean }, { greeting: string; blob: string }>(
        "io.echo",
        { name: "LargeOutput", big: true },
        { maxWaitMs: 15_000 }
      );
      expect(bigResult.ok).toBe(true);
      if (bigResult.ok) {
        expect(bigResult.output.blob.length).toBe(160_000);
      }
      expect(containerExecuteHits).toBe(0);

      // 3. Run workflow with ctx.continueAsNew() on Worker (chains cursor 0 -> 1 -> 2, 0 Container calls!)
      const batch0 = await client.triggerAndWait<{ cursor: number; sum: number }, { continuedAsNewRunId: string }>(
        "io.batch-continue",
        { cursor: 0, sum: 0 },
        { maxWaitMs: 15_000 }
      );
      expect(batch0.ok).toBe(true);
      if (!batch0.ok) throw new Error("batch0 failed");
      expect(batch0.output.continuedAsNewRunId).toMatch(/^run_/);

      const batch1 = await client.waitForRun<{ continuedAsNewRunId: string }>(
        batch0.output.continuedAsNewRunId,
        { maxWaitMs: 15_000 }
      );
      expect(batch1.ok).toBe(true);
      if (!batch1.ok) throw new Error("batch1 failed");
      expect(batch1.output.continuedAsNewRunId).toMatch(/^run_/);

      const batch2 = await client.waitForRun<{ done: boolean; total: number }>(
        batch1.output.continuedAsNewRunId,
        { maxWaitMs: 15_000 }
      );
      expect(batch2.ok).toBe(true);
      if (batch2.ok) {
        // batch 0 = 5, batch 1 = 15, batch 2 = 25 => total = 45
        expect(batch2.output).toEqual({ done: true, total: 45 });
      }
      expect(containerExecuteHits).toBe(0);

      // 4. Run Container task (`node:child_process`) in the EXACT SAME project -> routes to Container Supervisor!
      const procResult = await client.triggerAndWait<{ tag: string }, { tag: string; hasNode: boolean; engine: string }>(
        "container.proc",
        { tag: "dual-check" },
        { maxWaitMs: 20_000 }
      );
      expect(procResult.ok).toBe(true);
      if (procResult.ok) {
        expect(procResult.output).toEqual({ tag: "dual-check", hasNode: true, engine: "container" });
      }
      expect(containerExecuteHits).toBe(1);

      // 5. Schedule Circuit Breaker: trigger failing schedule twice via SchedulerDO alarm -> auto-pauses!
      const schedStub = (await cp.mf.getDurableObjectNamespace("SCHEDULER_DO")).get(
        (await cp.mf.getDurableObjectNamespace("SCHEDULER_DO")).idFromName("proj_dual_e2e:production:s0")
      );
      for (let i = 0; i < 2; i++) {
        if (i > 0) await delay(1_100);
        await schedStub.fetch("https://scheduler.internal/dev/run-alarm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ forceCronScheduleId: "sched_io.failing-cron" }),
        });
        // Wait for the Worker attempt to fail and record outcome
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const sRes = await fetch(`${cp.baseUrl}/v1/schedules`, {
            headers: { authorization: `Bearer ${apiKey}` },
          });
          const sData = (await sRes.json()) as {
            schedules: Array<{ schedule_id: string; consecutive_failures: number; enabled: number; paused_reason: string | null }>;
          };
          const row = sData.schedules.find((s) => s.schedule_id === "sched_io.failing-cron");
          if (row && row.consecutive_failures >= i + 1) break;
          await delay(100);
        }
      }

      const afterTripRes = await fetch(`${cp.baseUrl}/v1/schedules`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      const afterTrip = (await afterTripRes.json()) as {
        schedules: Array<{ schedule_id: string; consecutive_failures: number; enabled: number; paused_reason: string | null }>;
      };
      const tripped = afterTrip.schedules.find((s) => s.schedule_id === "sched_io.failing-cron");
      expect(tripped).toMatchObject({
        enabled: 0,
        consecutive_failures: 2,
        paused_reason: "CIRCUIT_OPEN",
      });

      // Resume paused schedule via API -> resets counter and re-enables!
      const resumeRes = await fetch(`${cp.baseUrl}/v1/schedules/sched_io.failing-cron/resume`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(resumeRes.ok).toBe(true);
      const resumed = (await resumeRes.json()) as { enabled: boolean; consecutiveFailures: number; pausedReason: string | null };
      expect(resumed).toMatchObject({ enabled: true, consecutiveFailures: 0, pausedReason: null });

      // 6. Version-mismatch graceful fallback: deploy a second release whose workerBundle SHA differs
      //    from the running Companion Worker -> SchedulerDO gets 409 and falls back seamlessly to Container!
      fs.writeFileSync(
        path.join(projectRoot, "workers/io-tasks.ts"),
        fs.readFileSync(path.join(projectRoot, "workers/io-tasks.ts"), "utf8").replace("Hello ", "Fallback ")
      );
      const builtV2 = await buildProjectRelease({
        projectRoot,
        projectId: "proj_dual_e2e",
        environment: "production",
      });
      expect(builtV2.manifest.workerBundle?.sha256).not.toBe(built.manifest.workerBundle?.sha256);
      const deployedV2 = await publishBuiltRelease(builtV2, {
        apiUrl: cp.baseUrl,
        apiKey,
        setAsDefault: true,
      });
      const clientV2 = createTasksClient({
        apiUrl: cp.baseUrl,
        apiKey,
        preferredReleaseId: deployedV2.releaseId,
        defaultReleaseMode: "strict",
      });
      const beforeFallbackHits = containerExecuteHits;
      const fallbackRes = await clientV2.triggerAndWait<{ name: string }, { greeting: string; secret: string | null }>(
        "io.echo",
        { name: "PinnedV2" },
        { maxWaitMs: 20_000 }
      );
      expect(fallbackRes.ok).toBe(true);
      if (fallbackRes.ok) {
        expect(fallbackRes.output.greeting).toBe("Fallback PinnedV2");
      }
      expect(containerExecuteHits).toBe(beforeFallbackHits + 1);
    } finally {
      rawSupervisor.close();
      await cp?.dispose();
    }
  }, 60_000);

  it("applies Adaptive Idle Sleep hint in ManagedInstanceDO (10s fast sleep vs 60s default)", async () => {
    let active: Record<string, number> = {};
    const storage = {
      async get() { return { ...active }; },
      async put(_k: string, next: Record<string, number>) { active = { ...next }; },
      async setAlarm() {},
      async deleteAlarm() {},
    };
    const send = vi.fn(async (req: Request) =>
      req.method === "GET" ? new Response("ready") : Response.json({ accepted: true }, { status: 202 })
    );
    const container = {
      images: { node24_slim: { tag: "t" } },
      running: false,
      start: vi.fn(() => { container.running = true; }),
      destroy: vi.fn(async () => { container.running = false; }),
      setInactivityTimeout: vi.fn(async () => {}),
      getTcpPort: vi.fn(() => ({ fetch: send })),
    };

    const inst = new ManagedInstanceDO(
      { storage, container, blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn() } as never,
      {
        DEFAULT_SLEEP_AFTER_SEC: "60",
        MANAGED_BASE_IMAGE: "cloudflare/debian-trixie",
        JWT_SIGNING_SECRET: "unit-test",
        CONTROL_PLANE_CALLBACK_URL: "https://control.test",
      } as never
    );

    const exec = (attemptId: string, machine = "lite") =>
      inst.fetch(
        new Request("https://instance.test/execute", {
          method: "POST",
          body: JSON.stringify({
            executePayload: {
              attemptId,
              leaseId: "lease-" + attemptId,
              runtimeProfile: "node24-slim",
              machine,
              projectId: "p",
              environment: "production",
              timeoutSec: 30,
            },
            schedulerKey: "p:production:s0",
          }),
        })
      );

    expect((await exec("a1", "lite")).status).toBe(202);
    expect(container.start).toHaveBeenCalledWith(expect.objectContaining({ instance: "lite" }));

    // Fast adaptive sleep hint (10s) when SchedulerDO reports no imminent work
    await inst.fetch(
      new Request("https://instance.test/attempt-finished", {
        method: "POST",
        body: JSON.stringify({ attemptId: "a1", idleHintSec: 10 }),
      })
    );
    expect(container.setInactivityTimeout).toHaveBeenLastCalledWith(10_000);

    // Warm sleep hint (60s) when SchedulerDO reports queued/imminent work
    expect((await exec("a2", "lite")).status).toBe(202);
    await inst.fetch(
      new Request("https://instance.test/attempt-finished", {
        method: "POST",
        body: JSON.stringify({ attemptId: "a2", idleHintSec: 60 }),
      })
    );
    expect(container.setInactivityTimeout).toHaveBeenLastCalledWith(60_000);
  });
});
