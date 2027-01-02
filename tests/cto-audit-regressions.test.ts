import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INLINE_PAYLOAD_LIMIT_BYTES,
  createAttemptId,
  createLeaseId,
  createRunId,
  type ExecutePayload,
  type PoolToRunnerMessage,
  type RunnerToPoolMessage,
} from "@flaretask/protocol";
import { packDirectoryToArchive } from "@flaretask/protocol/archive";
import { configure, resetConfiguration, schemaTask, task } from "@flaretask/sdk";
import { z } from "zod";
import { buildProjectRelease } from "../packages/cli/src/builder.js";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import controlPlaneWorker from "../apps/control-plane/src/index.js";
import { ManagedInstanceDO } from "../apps/control-plane/src/do/instance-do.js";
import { sha256Hex, signScopedToken, verifyScopedToken } from "../apps/control-plane/src/lib/auth.js";
import {
  decryptSecretValue,
  encryptSecretValue,
  signR2DownloadUrl,
  verifyR2DownloadSignature,
} from "../apps/control-plane/src/lib/crypto.js";
import { createSupervisorServer, spawnIsolatedAttempt } from "../apps/runtime-supervisor/src/index.js";
import { SelfHostedAgent } from "../apps/self-hosted-agent/src/index.js";
import { startLocalControlPlane } from "./helpers/local-miniflare.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  resetConfiguration();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("CTO Audit Regressions", () => {
  it("1. task.config.ts global execution defaults apply when omitted on tasks and respect task overrides", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-cfg-defaults-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "workers"), { recursive: true });
    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");

    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "cfg-test", type: "module" }));
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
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
      path.join(dir, "task.config.ts"),
      `import { defineConfig } from "@flaretask/sdk";
export default defineConfig({
  dirs: ["./workers"],
  runtime: "node24-slim",
  machine: "standard-2",
  pool: "self-hosted:gpu-cluster",
  maxDuration: "45m",
  retries: {
    default: {
      maxAttempts: 5,
      minTimeoutInMs: 450,
      maxTimeoutInMs: 9000,
      factor: 3,
      randomize: false,
    },
  },
});`
    );
    fs.writeFileSync(
      path.join(dir, "workers/jobs.ts"),
      `import { task } from "@flaretask/sdk";
export const inheritedJob = task({
  id: "job.inherited",
  async run() { return "ok"; },
});
export const overriddenJob = task({
  id: "job.overridden",
  runtime: "node22-slim",
  machine: "lite",
  pool: "cloudflare",
  maxDuration: "2m",
  retry: { maxAttempts: 1 },
  async run() { return "custom"; },
});`
    );

    const built = await buildProjectRelease({
      projectRoot: dir,
      projectId: "proj_cfg",
      environment: "staging",
      outDir: path.join(dir, "out"),
    });

    const inherited = built.manifest.tasks.find((t) => t.id === "job.inherited")!;
    expect(inherited).toMatchObject({
      runtime: "node24-slim",
      machine: "standard-2",
      pool: "self-hosted:gpu-cluster",
      timeoutSec: 2700,
      retry: {
        maxAttempts: 5,
        initialDelayMs: 450,
        maxDelayMs: 9000,
        factor: 3,
        randomize: false,
      },
    });

    const overridden = built.manifest.tasks.find((t) => t.id === "job.overridden")!;
    expect(overridden).toMatchObject({
      runtime: "node22-slim",
      machine: "lite",
      pool: "cloudflare",
      timeoutSec: 120,
      retry: {
        maxAttempts: 1,
        initialDelayMs: 450,
        maxDelayMs: 9000,
        randomize: false,
      },
    });
  });

  it("2. deployProjectRelease promotes a reused content-hashed release back to default after git revert", async () => {
    const cp = await startLocalControlPlane();
    cleanups.push(() => cp.dispose());
    const apiKey = "key_revert_test";
    await cp.seedProjectAndKey({
      tenantId: "t_rev",
      projectId: "proj_rev",
      environment: "production",
      apiKey,
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-revert-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "workers"), { recursive: true });
    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "rev-test", type: "module" }));
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: { "@flaretask/sdk": [sdkDist] },
        },
      })
    );

    const v1Code = `import { schedules, task } from "@flaretask/sdk";
export const job = task({ id: "calc", async run() { return 1; } });
export const cronV1 = schedules.task({ id: "cron.v1", cron: "0 6 * * *", async run() { return "v1"; } });`;
    const v2Code = `import { schedules, task } from "@flaretask/sdk";
export const job = task({ id: "calc", async run() { return 2; } });
export const cronV2 = schedules.task({ id: "cron.v2", cron: "0 12 * * *", async run() { return "v2"; } });`;

    // 1. Deploy Release A (v1)
    fs.writeFileSync(path.join(dir, "workers/job.ts"), v1Code);
    const relA = await deployProjectRelease({
      projectRoot: dir,
      projectId: "proj_rev",
      environment: "production",
      apiUrl: cp.baseUrl,
      apiKey,
      setAsDefault: true,
    });
    expect(relA.reusedExisting).toBe(false);

    // 2. Deploy Release B (v2) -> becomes new default
    fs.writeFileSync(path.join(dir, "workers/job.ts"), v2Code);
    const relB = await deployProjectRelease({
      projectRoot: dir,
      projectId: "proj_rev",
      environment: "production",
      apiUrl: cp.baseUrl,
      apiKey,
      setAsDefault: true,
    });
    expect(relB.releaseId).not.toBe(relA.releaseId);

    // 3. Revert code back to v1 -> deduplicates AND promotes relA back to default + syncs v1 schedules!
    fs.writeFileSync(path.join(dir, "workers/job.ts"), v1Code);
    const reverted = await deployProjectRelease({
      projectRoot: dir,
      projectId: "proj_rev",
      environment: "production",
      apiUrl: cp.baseUrl,
      apiKey,
      setAsDefault: true,
    });
    expect(reverted.reusedExisting).toBe(true);
    expect(reverted.releaseId).toBe(relA.releaseId);

    const relList = await (
      await fetch(`${cp.baseUrl}/v1/releases`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json() as { defaultReleaseId: string };
    expect(relList.defaultReleaseId).toBe(relA.releaseId);

    const schedList = await (
      await fetch(`${cp.baseUrl}/v1/schedules`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json() as { schedules: Array<{ task_id: string; enabled: number }> };
    expect(schedList.schedules.find((s) => s.task_id === "cron.v1")?.enabled).toBe(1);
    expect(schedList.schedules.find((s) => s.task_id === "cron.v2")?.enabled).toBe(0);
  });

  it("3. myTask.trigger() automatically derives concurrencyKey from task concurrency.key(input)", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    configure({
      apiUrl: "https://api.example.invalid",
      apiKey: "test-key",
      fetchImpl: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          runId: createRunId(0),
          status: "queued",
          releaseId: "rel_1",
          deduplicated: false,
        });
      },
    });

    const charge = schemaTask({
      id: "billing.charge",
      schema: z.object({ customerId: z.string(), prefix: z.string().default("cust") }),
      concurrency: {
        key: (parsed) => `${parsed.prefix}:${parsed.customerId}`,
        limit: 1,
      },
      async run(input) {
        return input.customerId;
      },
    });

    await charge.trigger({ customerId: "42" });
    expect(capturedBodies[0]?.concurrencyKey).toBe("cust:42");

    await charge.trigger({ customerId: "42" }, { concurrencyKey: "override:42" });
    expect(capturedBodies[1]?.concurrencyKey).toBe("override:42");
  });

  it("4. ManagedInstanceDO forwards machine preset & SUPERVISOR_SHA256 to Cloudflare Container startup", async () => {
    let active: Record<string, number> = {};
    const container = {
      images: {},
      running: false,
      start: vi.fn((_opts: Record<string, unknown>) => {
        container.running = true;
      }),
      destroy: vi.fn(async () => {
        container.running = false;
      }),
      setInactivityTimeout: vi.fn(async () => {}),
      getTcpPort: vi.fn(() => ({
        fetch: vi.fn(async (req: Request) =>
          req.method === "GET" ? new Response("ok") : Response.json({ accepted: true }, { status: 202 })
        ),
      })),
    };
    const expectedSha = "e".repeat(64);
    const instance = new ManagedInstanceDO(
      {
        storage: {
          async get() { return { ...active }; },
          async put(_k: string, next: Record<string, number>) { active = { ...next }; },
          async setAlarm() {},
          async deleteAlarm() {},
        },
        container,
        blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
      } as never,
      {
        DEFAULT_SLEEP_AFTER_SEC: "30",
        MANAGED_BASE_IMAGE: "cloudflare/debian-trixie",
        SUPERVISOR_EXPECTED_SHA256: expectedSha,
        JWT_SIGNING_SECRET: "unit-secret",
        CONTROL_PLANE_CALLBACK_URL: "https://cp.test",
      } as never
    );

    const res = await instance.fetch(
      new Request("https://instance.internal/execute", {
        method: "POST",
        body: JSON.stringify({
          executePayload: {
            attemptId: "att_m1",
            leaseId: "lse_m1",
            runtimeProfile: "node24-slim",
            machine: "standard-2",
            projectId: "proj",
            environment: "production",
            timeoutSec: 60,
          },
          schedulerKey: "proj:production:s0",
        }),
      })
    );
    expect(res.status).toBe(202);
    expect(container.start).toHaveBeenCalledWith(
      expect.objectContaining({
        image: "cloudflare/debian-trixie",
        instance: "standard-2",
        env: expect.objectContaining({
          SUPERVISOR_SHA256: expectedSha,
        }),
      })
    );
  });

  it("5. SchedulerDO enforces requiredCaps matching in PoolDO and honors catchError({ retryAt })", async () => {
    const cp = await startLocalControlPlane();
    cleanups.push(() => cp.dispose());
    const apiKey = "key_caps_retry";
    const pool = "self-hosted:mixed";
    await cp.seedProjectAndKey({ tenantId: "t1", projectId: "p1", environment: "staging", apiKey });
    await cp.seedPoolAndRunner({
      poolId: pool,
      tenantId: "t1",
      kind: "self-hosted",
      allowedProjects: ["p1"],
      runnerId: "cpu-runner",
    });
    const db = await cp.mf.getD1Database("CATALOG_DB");
    await db
      .prepare(
        `INSERT INTO runners (runner_id, pool_id, tenant_id, runner_kind, token_hash, arch, capabilities_json, status, created_at_ms)
         VALUES ('gpu-runner', ?, 't1', 'self-hosted', ?, 'linux/amd64', '["gpu"]', 'active', ?)`
      )
      .bind(pool, await sha256Hex("tok"), Date.now())
      .run();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-caps-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "workers"), { recursive: true });
    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "caps", type: "module" }));
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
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
      path.join(dir, "workers/gpu.ts"),
      `import { task } from "@flaretask/sdk";
export const gpuTask = task({
  id: "gpu.render",
  pool: "${pool}",
  requiredCaps: ["gpu"],
  retry: { maxAttempts: 3, initialDelayMs: 60000, maxDelayMs: 60000, randomize: false },
  catchError({ ctx }) {
    if (ctx.attemptNumber === 1) {
      return { retryAt: new Date(Date.now() + 250) };
    }
  },
  async run(_input, ctx) {
    if (ctx.attemptNumber === 1) throw new Error("rate_limited_429");
    return { attempt: ctx.attemptNumber, runner: "gpu" };
  },
});`
    );

    await deployProjectRelease({
      projectRoot: dir,
      projectId: "p1",
      environment: "staging",
      apiUrl: cp.baseUrl,
      apiKey,
      setAsDefault: true,
    });

    // Connect CPU-only runner first (capabilities: []) -> MUST NOT receive the `gpu` task!
    const cpuAgent = new SelfHostedAgent({
      poolWsUrl: `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent(pool)}/connect`,
      controlPlaneHttpUrl: cp.baseUrl,
      runnerId: "cpu-runner",
      runnerToken: "tok",
      totalSlots: 2,
      capabilities: [],
      cacheDir: path.join(dir, "cpu-cache"),
    });
    await cpuAgent.start();
    cleanups.push(() => cpuAgent.stop());

    const trig = await (
      await fetch(`${cp.baseUrl}/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ taskId: "gpu.render", input: {} }),
      })
    ).json() as { runId: string };

    await new Promise((r) => setTimeout(r, 250));
    const stillQueued = await (
      await fetch(`${cp.baseUrl}/v1/runs/${trig.runId}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json() as { status: string };
    expect(stillQueued.status).toBe("queued");

    // Now connect GPU-capable runner -> picks up task, fails attempt 1 with retryAt(+250ms instead of 60s!), and succeeds on attempt 2!
    const gpuAgent = new SelfHostedAgent({
      poolWsUrl: `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent(pool)}/connect`,
      controlPlaneHttpUrl: cp.baseUrl,
      runnerId: "gpu-runner",
      runnerToken: "tok",
      totalSlots: 2,
      capabilities: ["gpu"],
      cacheDir: path.join(dir, "gpu-cache"),
    });
    await gpuAgent.start();
    cleanups.push(() => gpuAgent.stop());

    // Wait for retry_wait via retryAt (+250ms) and trigger alarm once due
    await vi.waitFor(async () => {
      const detail = await (
        await fetch(`${cp.baseUrl}/v1/runs/${trig.runId}?diagnostics=1`, {
          headers: { authorization: `Bearer ${apiKey}` },
        })
      ).json() as { status: string; diagnostics?: { nextWakeupAtMs: number } };
      expect(detail.status).toBe("retry_wait");
      // Prove retryAt overrode the 60,000ms initialDelayMs!
      expect((detail.diagnostics?.nextWakeupAtMs ?? Infinity) - Date.now()).toBeLessThan(5_000);
    }, { timeout: 5_000 });

    await new Promise((r) => setTimeout(r, 300));
    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ shardId: 0 }),
    });

    const completed = await (
      await fetch(`${cp.baseUrl}/v1/runs/${trig.runId}/wait?timeoutSec=10`, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
    ).json() as { status: string; attemptCount: number; output: { json: unknown } };
    expect(completed.status).toBe("succeeded");
    expect(completed.attemptCount).toBe(2);
    expect(completed.output.json).toEqual({ attempt: 2, runner: "gpu" });
  });

  it("6. SelfHostedAgent autoReconnect keeps active child task alive across transient WSS drop", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-reconnect-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const entryDir = path.join(dir, "bundle");
    fs.mkdirSync(entryDir, { recursive: true });
    fs.writeFileSync(
      path.join(entryDir, "entry.mjs"),
      `export default async function() {
        await new Promise((r) => setTimeout(r, 450));
        return { survivedDisconnect: true };
      }`
    );
    const archive = packDirectoryToArchive(entryDir);

    const sockets: FakeSocket[] = [];
    class FakeSocket extends EventTarget {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      sent: RunnerToPoolMessage[] = [];
      constructor() {
        super();
        sockets.push(this);
        queueMicrotask(() => {
          this.dispatchEvent(new Event("open"));
          queueMicrotask(() => {
            const reg = this.sent.find((m) => m.type === "register");
            if (reg && reg.type === "register") {
              this.receive({
                type: "registered",
                sessionId: reg.sessionId,
                heartbeatIntervalSec: 15,
                killOrphans: [],
              });
            }
          });
        });
      }
      send(raw: string) {
        this.sent.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
        this.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
      }
      receive(msg: PoolToRunnerMessage) {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(msg) }));
      }
    }

    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (url: string | URL | Request) => {
      if (String(url).endsWith("/code")) return new Response(new Uint8Array(archive.buffer));
      return Response.json({ accepted: true, ingested: 1 }, { status: 202 });
    });

    const agent = new SelfHostedAgent({
      poolWsUrl: "ws://127.0.0.1/v1/pools/self-hosted:test/connect",
      controlPlaneHttpUrl: "http://127.0.0.1",
      runnerId: "resilient-1",
      runnerToken: "tok",
      totalSlots: 2,
      capabilities: [],
      cacheDir: path.join(dir, "cache"),
      autoReconnect: true,
      reconnectInitialDelayMs: 100,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const payload: ExecutePayload = {
      runId: createRunId(0),
      projectId: "proj",
      environment: "prod",
      taskId: "long.job",
      releaseId: "rel_1",
      attemptId: createAttemptId(),
      attemptNumber: 1,
      maxAttempts: 3,
      leaseId: createLeaseId(),
      leaseDurationSec: 60,
      timeoutSec: 10,
      slotId: "slot-1",
      idempotencyKey: "idem-rec",
      runtimeProfile: "node22-slim",
      attemptToken: "tok_att",
      input: { kind: "inline", json: {}, sizeBytes: 2 },
      completedSteps: {},
      bundles: { codeUrl: "http://127.0.0.1/code", codeSha256: archive.sha256 },
    };

    sockets[0]!.receive({ type: "execute", payload });
    // Wait until child has spawned (bundle extracted), then drop socket 0 mid-run!
    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(dir, "cache", "code", archive.sha256, ".ready"))).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 60));
    sockets[0]!.close();

    // Agent reconnects automatically on sockets[1], reports active attempt, and delivers completion!
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
    await vi.waitFor(() => {
      const complete = sockets[1]!.sent.find((m) => m.type === "complete");
      expect(complete).toMatchObject({
        ok: true,
        runId: payload.runId,
        output: { kind: "inline", json: { survivedDisconnect: true } },
      });
    }, { timeout: 4_000 });
  });

  it("7. Linux cloud build rejects missing Linux native optionalDependencies on external packages", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-native-ext-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "workers"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "fake-sharp"), { recursive: true });
    fs.mkdirSync(path.join(dir, "node_modules", "@fake-sharp", "darwin-arm64"), { recursive: true });

    const sdkDist = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "ext-check", type: "module" }));
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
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
      path.join(dir, "node_modules", "fake-sharp", "package.json"),
      JSON.stringify({
        name: "fake-sharp",
        version: "1.0.0",
        type: "module",
        main: "index.mjs",
        optionalDependencies: {
          "@fake-sharp/darwin-arm64": "1.0.0",
          "@fake-sharp/linux-x64": "1.0.0",
        },
      })
    );
    fs.writeFileSync(path.join(dir, "node_modules", "fake-sharp", "index.mjs"), "export default () => 1;\n");
    fs.writeFileSync(
      path.join(dir, "node_modules", "@fake-sharp", "darwin-arm64", "package.json"),
      JSON.stringify({ name: "@fake-sharp/darwin-arm64", version: "1.0.0", os: ["darwin"], cpu: ["arm64"] })
    );
    fs.writeFileSync(
      path.join(dir, "workers", "img.ts"),
      `import fakeSharp from "fake-sharp";
import { task } from "@flaretask/sdk";
export const resize = task({ id: "img.resize", async run() { return fakeSharp(); } });`
    );

    // Host build succeeds with a helpful warning
    const hostBuilt = await buildProjectRelease({
      projectRoot: dir,
      projectId: "proj",
      environment: "dev",
      external: ["fake-sharp"],
      targetPlatform: "host",
      outDir: path.join(dir, "out-host"),
    });
    expect(hostBuilt.warnings[0]).toContain("@fake-sharp/linux-x64");

    // Linux cloud build fails fast before uploading broken darwin/win32 binaries
    await expect(
      buildProjectRelease({
        projectRoot: dir,
        projectId: "proj",
        environment: "production",
        external: ["fake-sharp"],
        targetPlatform: "linux",
        outDir: path.join(dir, "out-linux"),
      })
    ).rejects.toThrow(/--os=linux --cpu=x64 @fake-sharp\/linux-x64/);
  });

  it("8. Supervisor streams live logs while running, preserves logs on timeout, and offloads >128 KiB steps to R2", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-logs-step-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const ingestedBatches: Array<{ attemptId: string; messages: string[] }> = [];
    const uploadedArtifacts = new Map<string, Buffer>();
    const committedSteps: Array<{ stepKey: string; kind: string; r2Key?: string; sha256?: string }> = [];
    let cbUrl = "";

    const cbServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const buf = Buffer.concat(chunks);
      const u = new URL(req.url ?? "/", cbUrl);

      if (u.pathname === "/v1/attempts/ack" || u.pathname === "/v1/attempts/heartbeat") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accepted: true, results: [] }));
        return;
      }
      if (u.pathname === "/v1/logs/ingest") {
        const parsed = JSON.parse(buf.toString("utf8")) as {
          attemptId: string;
          entries: Array<{ message: string }>;
        };
        ingestedBatches.push({
          attemptId: parsed.attemptId,
          messages: parsed.entries.map((e) => e.message),
        });
        res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ ingested: parsed.entries.length }));
        return;
      }
      if (u.pathname === "/v1/artifacts/upload") {
        const name = u.searchParams.get("name") ?? "file.bin";
        const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
        const r2Key = `tenants/t1/projects/p1/runs/r1/attempts/a1/${name}`;
        uploadedArtifacts.set(r2Key, buf);
        res.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({ id: "art_1", name, r2Key, sha256, sizeBytes: buf.byteLength, downloadUrl: `${cbUrl}/r2?key=${encodeURIComponent(r2Key)}` })
        );
        return;
      }
      if (u.pathname === "/r2") {
        const key = u.searchParams.get("key") ?? "";
        const stored = uploadedArtifacts.get(key);
        res.writeHead(stored ? 200 : 404).end(stored);
        return;
      }
      if (u.pathname === "/v1/attempts/step") {
        const parsed = JSON.parse(buf.toString("utf8")) as {
          stepKey: string;
          output: { kind: string; r2Key?: string; sha256?: string };
        };
        committedSteps.push({
          stepKey: parsed.stepKey,
          kind: parsed.output.kind,
          r2Key: parsed.output.r2Key,
          sha256: parsed.output.sha256,
        });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accepted: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ accepted: true }));
    });
    await new Promise<void>((r) => cbServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      cbServer.closeAllConnections();
      cbServer.close();
    });
    cbUrl = `http://127.0.0.1:${(cbServer.address() as AddressInfo).port}`;

    // Part A: >128 KiB step output offloads to R2 & hydrates cleanly on replay
    const bigStepEntry = path.join(dir, "big-step.mjs");
    fs.writeFileSync(
      bigStepEntry,
      `export default async function(_input, ctx) {
        const big = await ctx.step.run("large-dataset", async () => ({ blob: "Z".repeat(${INLINE_PAYLOAD_LIMIT_BYTES + 20_000}) }));
        return big.blob.length;
      }`
    );
    const stepPayload: ExecutePayload = {
      runId: createRunId(0),
      projectId: "p1",
      environment: "dev",
      taskId: "step.large",
      releaseId: "rel_1",
      attemptId: createAttemptId(),
      attemptNumber: 1,
      maxAttempts: 3,
      leaseId: createLeaseId(),
      leaseDurationSec: 60,
      timeoutSec: 15,
      slotId: "s0",
      idempotencyKey: "idem-step",
      runtimeProfile: "node22-slim",
      attemptToken: "tok",
      input: { kind: "inline", json: {}, sizeBytes: 2 },
      completedSteps: {},
    };
    const stepRes = await spawnIsolatedAttempt({
      payload: stepPayload,
      entryModulePath: bigStepEntry,
      cwd: dir,
      callbackBaseUrl: cbUrl,
    }).promise;
    expect(stepRes.ok).toBe(true);
    expect(stepRes.output).toBe(INLINE_PAYLOAD_LIMIT_BYTES + 20_000);
    expect(committedSteps[0]).toMatchObject({ stepKey: "large-dataset", kind: "r2" });

    // Replay using the R2 step ref -> does NOT re-execute step, hydrates from presignedGetUrl!
    const committed = committedSteps[0]!;
    const replayRes = await spawnIsolatedAttempt({
      payload: {
        ...stepPayload,
        completedSteps: {
          "large-dataset": {
            kind: "r2",
            r2Key: committed.r2Key!,
            sha256: committed.sha256!,
            sizeBytes: uploadedArtifacts.get(committed.r2Key!)!.byteLength,
            presignedGetUrl: `${cbUrl}/r2?key=${encodeURIComponent(committed.r2Key!)}`,
          },
        },
      },
      entryModulePath: bigStepEntry,
      cwd: dir,
      callbackBaseUrl: cbUrl,
    }).promise;
    expect(replayRes.ok).toBe(true);
    expect(replayRes.output).toBe(INLINE_PAYLOAD_LIMIT_BYTES + 20_000);
    expect(committedSteps).toHaveLength(1);

    // Part B: Live log flush during run AND preserved diagnostic logs when task times out!
    const hangEntry = path.join(dir, "hang-with-logs.mjs");
    fs.writeFileSync(
      hangEntry,
      `export default async function() {
        console.log("BOOT_DIAGNOSTIC_LINE_1");
        await new Promise((r) => setTimeout(r, 350));
        console.error("STUCK_BEFORE_TIMEOUT_LINE_2");
        await new Promise((r) => setTimeout(r, 30_000));
      }`
    );
    const sup = createSupervisorServer({
      cacheDir: path.join(dir, "sup-cache"),
      logFlushIntervalMs: 150,
    });
    await new Promise<void>((r) => sup.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      sup.closeAllConnections();
      sup.close();
    });
    const supUrl = `http://127.0.0.1:${(sup.address() as AddressInfo).port}`;

    const timeoutPayload: ExecutePayload = {
      ...stepPayload,
      attemptId: createAttemptId(),
      timeoutSec: 1,
    };
    await fetch(`${supUrl}/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        executePayload: timeoutPayload,
        callbackBaseUrl: cbUrl,
        entryModulePath: hangEntry,
        cwd: dir,
      }),
    });

    // Live flush happens BEFORE the 1s timeout even finishes!
    await vi.waitFor(() => {
      const allLines = ingestedBatches
        .filter((b) => b.attemptId === timeoutPayload.attemptId)
        .flatMap((b) => b.messages);
      expect(allLines).toContain("BOOT_DIAGNOSTIC_LINE_1");
    }, { timeout: 2_000 });

    // After the 1s timeout kills the child, the final pre-timeout log line is STILL flushed!
    await vi.waitFor(async () => {
      const health = (await (await fetch(`${supUrl}/healthz`)).json()) as { activeAttempts: number };
      expect(health.activeAttempts).toBe(0);
    }, { timeout: 8_000 });

    const finalLines = ingestedBatches
      .filter((b) => b.attemptId === timeoutPayload.attemptId)
      .flatMap((b) => b.messages);
    expect(finalLines).toContain("BOOT_DIAGNOSTIC_LINE_1");
    expect(finalLines).toContain("STUCK_BEFORE_TIMEOUT_LINE_2");
  });

  it("9. D1 archived-run fallback after 7d hot retention, 413 upload bounds, and zero-downtime key rotation", async () => {
    // Part A: Fail-closed crypto, v2 domain-separated vault, legacy v1 compatibility, and PREVIOUS_JWT_SIGNING_SECRET rotation
    await expect(encryptSecretValue("plain", "")).rejects.toThrow(/JWT_SIGNING_SECRET/);
    await expect(signR2DownloadUrl({ baseUrl: "https://cp.test", r2Key: "a", secret: "   " })).rejects.toThrow();

    const oldSecret = "secret-generation-1";
    const newSecret = "secret-generation-2";

    // Simulate legacy v1 encrypted secret (raw SHA-256 AES-GCM without v2: prefix)
    const legacyHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(oldSecret));
    const legacyKey = await crypto.subtle.importKey("raw", legacyHash, { name: "AES-GCM" }, false, ["encrypt"]);
    const legacyIv = crypto.getRandomValues(new Uint8Array(12));
    const legacyCt = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: legacyIv }, legacyKey, new TextEncoder().encode("legacy-val"))
    );
    const legacyCtB64 = Buffer.from(legacyCt).toString("base64");
    const legacyIvB64 = Buffer.from(legacyIv).toString("base64");

    // Decrypts legacy v1 even after rotating master secret to `newSecret` with `previousMasterSecret = oldSecret`!
    expect(await decryptSecretValue(legacyCtB64, legacyIvB64, newSecret, oldSecret)).toBe("legacy-val");

    // New v2 domain-separated ciphertext starts with `v2:` and rotates cleanly
    const v2Enc = await encryptSecretValue("rotated-v2-secret", oldSecret);
    expect(v2Enc.ciphertextB64.startsWith("v2:")).toBe(true);
    expect(await decryptSecretValue(v2Enc.ciphertextB64, v2Enc.ivB64, newSecret, oldSecret)).toBe("rotated-v2-secret");

    // Scoped JWT & R2 download signature accept previousSecret during rotation
    const oldJwt = await signScopedToken(
      {
        sub: "public:run_s0_1234567890ab",
        scope: "run:read",
        tenantId: "t1",
        projectId: "p1",
        environment: "prod",
        runId: "run_s0_1234567890ab",
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      oldSecret
    );
    expect((await verifyScopedToken(oldJwt, newSecret, oldSecret))?.runId).toBe("run_s0_1234567890ab");

    const signedUrl = new URL(await signR2DownloadUrl({ baseUrl: "https://cp.test", r2Key: "k1", secret: oldSecret }));
    expect(
      await verifyR2DownloadSignature({
        r2Key: "k1",
        exp: Number(signedUrl.searchParams.get("exp")),
        sig: signedUrl.searchParams.get("sig")!,
        secret: newSecret,
        previousSecret: oldSecret,
      })
    ).toBe(true);

    // Part B: Archived run fallback from D1 read index when hot DO row has aged out + 413 upload guard
    const cp = await startLocalControlPlane({
      JWT_SIGNING_SECRET: newSecret,
      PREVIOUS_JWT_SIGNING_SECRET: oldSecret,
    });
    cleanups.push(() => cp.dispose());
    const ownerKey = "owner_arch";
    const foreignKey = "foreign_arch";
    await cp.seedProjectAndKey({ tenantId: "t1", projectId: "p1", environment: "prod", apiKey: ownerKey });
    await cp.seedProjectAndKey({ tenantId: "t2", projectId: "p2", environment: "prod", apiKey: foreignKey });

    const archivedRunId = createRunId(0);
    const db = await cp.mf.getD1Database("CATALOG_DB");
    const tenDaysAgo = Date.now() - 10 * 86_400_000;
    await db
      .prepare(
        `INSERT INTO run_read_index (
          run_id, tenant_id, project_id, environment, task_id, release_id, pool,
          queue_name, tags_json, status, attempt_count, error_code, error_message, created_at_ms, updated_at_ms
        ) VALUES (?, 't1', 'p1', 'prod', 'report.summary', 'rel_old', 'cloudflare', 'reports', '["archived-tag"]', 'succeeded', 1, NULL, NULL, ?, ?)`
      )
      .bind(archivedRunId, tenDaysAgo, tenDaysAgo + 500)
      .run();

    const bucket = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
    await bucket.put(
      `tenants/t1/projects/p1/logs/${archivedRunId}/att_old/1000-abcd1234.ndjson`,
      JSON.stringify({ ts: tenDaysAgo + 100, level: "info", message: "archived log line" }) + "\n"
    );

    // Owner gets 200 archived detail & logs even though SchedulerDO has zero rows for `archivedRunId`!
    const detailRes = await fetch(`${cp.baseUrl}/v1/runs/${archivedRunId}`, {
      headers: { authorization: `Bearer ${ownerKey}` },
    });
    expect(detailRes.status).toBe(200);
    expect(await detailRes.json()).toMatchObject({
      archived: true,
      runId: archivedRunId,
      taskId: "report.summary",
      status: "succeeded",
      tags: ["archived-tag"],
    });

    const logsRes = await fetch(`${cp.baseUrl}/v1/runs/${archivedRunId}/logs`, {
      headers: { authorization: `Bearer ${ownerKey}` },
    });
    expect(logsRes.status).toBe(200);
    expect(await logsRes.json()).toMatchObject({
      entries: [expect.objectContaining({ message: "archived log line" })],
    });

    // Foreign tenant still gets 404
    expect(
      (
        await fetch(`${cp.baseUrl}/v1/runs/${archivedRunId}`, {
          headers: { authorization: `Bearer ${foreignKey}` },
        })
      ).status
    ).toBe(404);

    // Oversized streamed POST (>2 MiB) to /v1/logs/ingest returns 413 PAYLOAD_TOO_LARGE
    const attemptTok = await signScopedToken(
      {
        sub: "runner-1",
        scope: "attempt:exec",
        tenantId: "t1",
        projectId: "p1",
        environment: "prod",
        runId: archivedRunId,
        attemptId: "att_1",
        leaseId: "lse_1",
        exp: Math.floor(Date.now() / 1000) + 120,
      },
      oldSecret
    );
    const overLogRes = await fetch(`${cp.baseUrl}/v1/logs/ingest`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${attemptTok}`,
        "content-type": "application/json",
      },
      body: new Uint8Array(2 * 1024 * 1024 + 1024),
    });
    expect(overLogRes.status).toBe(413);

    // Oversized Content-Length (>64 MiB) on release upload returns 413 before reading stream
    const mockAuthDb = {
      prepare: () => ({
        bind: () => ({
          first: async () => ({
            tenant_id: "t1",
            project_id: "p1",
            environment: "prod",
            scopes_json: '["releases:write"]',
          }),
        }),
      }),
    };
    const overBundleRes = await controlPlaneWorker.fetch(
      new Request(`https://cp.test/v1/releases/artifacts/code/${"a".repeat(64)}`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${ownerKey}`,
          "content-length": String(70 * 1024 * 1024),
        },
        body: "x",
      }),
      {
        ENVIRONMENT: "production",
        JWT_SIGNING_SECRET: newSecret,
        CATALOG_DB: mockAuthDb,
      } as never
    );
    expect(overBundleRes.status).toBe(413);
  });
});
