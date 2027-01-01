import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  parseDurationMs,
  parseDurationSec,
  resolveDelayToEpochMs,
} from "@flaretask/protocol";
import {
  AbortTaskRunError,
  configure,
  logger,
  resetConfiguration,
  retry,
  runWithTaskRuntime,
  runs,
  tasks,
  wait,
} from "@flaretask/sdk";
import { buildProjectRelease } from "../packages/cli/src/builder.js";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import { parseEnvFile, syncSecretsFromEnvFile } from "../packages/cli/src/secrets-sync.js";
import { computeNextCronFireMs } from "../apps/control-plane/src/lib/cron.js";
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js";
import { SelfHostedAgent } from "../apps/self-hosted-agent/src/index.js";
import {
  startLocalControlPlane,
  type LocalControlPlaneHarness,
} from "./helpers/local-miniflare.js";

async function waitUntil<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Timed out waiting for condition");
}

function scaffoldScreenshotProject(projectDir: string): void {
  fs.mkdirSync(path.join(projectDir, "src", "trigger", "utils"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "node_modules", "mock-sharp-native"), { recursive: true });
  fs.mkdirSync(path.join(projectDir, "node_modules", "mock-sharp-runtime"), { recursive: true });

  const sdkDistPath = path.resolve(process.cwd(), "packages/sdk/dist/index.js");
  const zodEntryPath = path.resolve(process.cwd(), "node_modules/zod");

  fs.writeFileSync(
    path.join(projectDir, "package.json"),
    JSON.stringify(
      {
        name: "screenshot-migration-fixture",
        version: "1.0.0",
        type: "module",
        dependencies: {
          "mock-sharp-native": "1.0.0",
        },
      },
      null,
      2
    )
  );

  // Mock external native package (`mock-sharp-native`) + transitive runtime dep (`mock-sharp-runtime`)
  fs.writeFileSync(
    path.join(projectDir, "node_modules", "mock-sharp-runtime", "package.json"),
    JSON.stringify({ name: "mock-sharp-runtime", version: "1.0.0", type: "module", main: "index.mjs" })
  );
  fs.writeFileSync(
    path.join(projectDir, "node_modules", "mock-sharp-runtime", "index.mjs"),
    `export function engineTag() { return "libvips-mock-v1"; }\n`
  );

  fs.writeFileSync(
    path.join(projectDir, "node_modules", "mock-sharp-native", "package.json"),
    JSON.stringify({
      name: "mock-sharp-native",
      version: "1.0.0",
      type: "module",
      main: "index.mjs",
      dependencies: {
        "mock-sharp-runtime": "1.0.0",
      },
    })
  );
  fs.writeFileSync(
    path.join(projectDir, "node_modules", "mock-sharp-native", "index.mjs"),
    `import { engineTag } from "mock-sharp-runtime";
export default function mockSharp(inputUrl) {
  return {
    resize(w, h) {
      return {
        toWebp() {
          return {
            source: inputUrl,
            width: w,
            height: h,
            format: "webp",
            engine: engineTag(),
          };
        },
      };
    },
  };
}
`
  );

  fs.writeFileSync(
    path.join(projectDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          paths: {
            "@/*": ["./src/*"],
            "@flaretask/sdk": [sdkDistPath],
            zod: [zodEntryPath],
          },
        },
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    path.join(projectDir, "task.config.ts"),
    `import { defineConfig } from "@flaretask/sdk";

export default defineConfig({
  project: "proj_screenshot_dx",
  dirs: ["./src/trigger"],
  runtime: "node22-slim",
  machine: "basic",
  maxDuration: "3d",
  retries: {
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 500,
      maxTimeoutInMs: 5000,
      factor: 2,
      randomize: false,
    },
  },
  build: {
    external: ["mock-sharp-native"],
  },
});
`
  );

  // Use separate queues for each workload.
  fs.writeFileSync(
    path.join(projectDir, "src", "trigger", "queues.ts"),
    `import { queue } from "@flaretask/sdk";

export const batchQueue = queue({ name: "submission-batches", concurrencyLimit: 1 });
export const pipelineQueue = queue({ name: "product-pipeline", concurrencyLimit: 2 });
export const screenshotQueue = queue({ name: "screenshots", concurrencyLimit: 1 });
export const emailQueue = queue({ name: "notifications", concurrencyLimit: 1 });
`
  );

  // Unit test inside src/trigger/ that MUST be ignored by scanner & builder!
  fs.writeFileSync(
    path.join(projectDir, "src", "trigger", "pipeline.test.ts"),
    `import { describe, it } from "vitest";
import { cookies } from "next/headers"; // Deliberately forbidden if mistakenly scanned!
describe("ignored test file", () => {
  it("should never be bundled", () => { void cookies; });
});
`
  );

  // Deep helper module calling child tasks + global logger WITHOUT passing ctx
  fs.writeFileSync(
    path.join(projectDir, "src", "trigger", "utils", "common-jobs.ts"),
    `import { logger } from "@flaretask/sdk";
import { takeScreenshotTask, enrichContentTask } from "../pipeline";

export async function runCommonProductJobs(url: string) {
  logger.info("common-jobs: starting parallel child pipeline", { url });
  const [shot, enriched] = await Promise.all([
    takeScreenshotTask.triggerAndWait({ url }),
    enrichContentTask.triggerAndWait({ url, maxRetries: 2 }),
  ]);
  if (!shot.ok) {
    throw new Error("Screenshot child failed: " + shot.error.message);
  }
  if (!enriched.ok) {
    throw new Error("Enrich child failed: " + enriched.error.message);
  }
  logger.info("common-jobs: child pipeline completed", { url, shotId: shot.id, enrichId: enriched.id });
  return {
    screenshotRunId: shot.id,
    screenshot: shot.output,
    enrichRunId: enriched.id,
    enriched: enriched.output,
  };
}
`
  );

  // Exercise the SDK through a multi-stage screenshot workflow.
  fs.writeFileSync(
    path.join(projectDir, "src", "trigger", "pipeline.ts"),
    `import { z } from "zod";
import mockSharp from "mock-sharp-native";
import {
  AbortTaskRunError,
  logger,
  retry,
  schedules,
  schemaTask,
  task,
  wait,
} from "@flaretask/sdk";
import { batchQueue, emailQueue, pipelineQueue, screenshotQueue } from "./queues";
import { runCommonProductJobs } from "./utils/common-jobs";

export const takeScreenshotTask = schemaTask({
  id: "take-screenshot",
  queue: screenshotQueue,
  machine: "standard-1",
  maxDuration: "10m",
  schema: z.object({
    url: z.string().url(),
    width: z.number().int().default(1280),
    height: z.number().int().default(800),
  }),
  async run(payload, ctx) {
    const thumb = mockSharp(payload.url).resize(payload.width, payload.height).toWebp();
    logger.info("Screenshot processed via external native module", {
      url: payload.url,
      engine: thumb.engine,
    });
    return {
      thumb,
      hasApiKey: process.env.SCREENSHOT_API_KEY === "fixture-only-screenshot-value",
      vpsSecret: process.env.VPS_ONLY_SECRET ?? null,
      attemptNumber: ctx.attemptNumber,
    };
  },
});

export const enrichContentTask = schemaTask({
  id: "enrich-content",
  queue: pipelineQueue,
  schema: z.object({
    url: z.string().url(),
    maxRetries: z.number().int().default(2),
  }),
  async run(payload) {
    let tries = 0;
    const summary = await retry.onThrow(
      async () => {
        tries++;
        if (tries < 2) throw new Error("transient_llm_rate_limit");
        await wait.for({ ms: 20 });
        return "Summary for " + payload.url;
      },
      { maxAttempts: payload.maxRetries + 1, minTimeoutInMs: 10, maxTimeoutInMs: 30, randomize: false }
    );
    return { summary, tries };
  },
});

export const analyzeProductTask = schemaTask({
  id: "analyze-product",
  queue: pipelineQueue,
  schema: z.object({
    url: z.string().url(),
  }),
  async run(payload) {
    const jobs = await runCommonProductJobs(payload.url);
    return {
      url: payload.url,
      ...jobs,
    };
  },
});

export const processFreeSubmissionsTask = schemaTask({
  id: "process-free-submissions",
  queue: batchQueue,
  maxDuration: "3d",
  schema: z.object({
    urls: z.array(z.string().url()).min(1),
  }),
  async run(payload) {
    const results = [];
    for (const url of payload.urls) {
      const res = await analyzeProductTask.triggerAndWait({ url });
      if (!res.ok) throw new Error("analyzeProduct failed: " + res.error.message);
      results.push({ analyzeRunId: res.id, data: res.output });
    }
    return { processedCount: results.length, results };
  },
});

const hookEvents: string[] = [];

export const lifecycleDemoTask = schemaTask({
  id: "lifecycle-demo",
  retry: { maxAttempts: 3, minTimeoutInMs: 200, maxTimeoutInMs: 500, randomize: false },
  schema: z.object({
    mode: z.enum(["ok", "abort", "skip-retry"]),
    locale: z.string().default("en"),
  }),
  async onStartAttempt({ payload, ctx }) {
    hookEvents.push("start:" + payload.mode + ":" + payload.locale + ":att" + ctx.attemptNumber);
  },
  async onSuccess({ payload, ctx }) {
    hookEvents.push("success:" + payload.mode);
    await ctx.artifacts.upload("hooks.json", JSON.stringify(hookEvents), {
      contentType: "application/json",
    });
  },
  async catchError({ payload }) {
    hookEvents.push("catchError:" + payload.mode);
    if (payload.mode === "skip-retry") {
      return { skipRetrying: true };
    }
  },
  async onFailure({ payload, error, ctx }) {
    hookEvents.push("failure:" + payload.mode + ":" + (error instanceof Error ? error.name : "err"));
    await ctx.artifacts.upload("hooks.json", JSON.stringify(hookEvents), {
      contentType: "application/json",
    });
  },
  async run(payload) {
    hookEvents.push("run:" + payload.mode);
    if (payload.mode === "abort") {
      throw new AbortTaskRunError("Permanent business error");
    }
    if (payload.mode === "skip-retry") {
      throw new Error("Non-retryable via catchError");
    }
    return { ok: true, locale: payload.locale };
  },
});

export const sendDripEmailTask = schemaTask({
  id: "send-drip-email",
  queue: emailQueue,
  schema: z.object({
    to: z.string().email(),
    template: z.string(),
  }),
  async run(payload) {
    return { sentTo: payload.to, template: payload.template };
  },
});

export const scheduledDigestTask = schedules.task({
  id: "daily-cn-digest",
  queue: emailQueue,
  cron: { pattern: "0 9 * * *", timezone: "Asia/Shanghai" },
  async run(payload) {
    return {
      scheduledAt: payload.scheduledAt,
      timezone: payload.timezone,
      hasDateObj: payload.timestamp instanceof Date,
    };
  },
});

export const serializedQueueTask = task({
  id: "serialized-queue-job",
  queue: screenshotQueue,
  async run(input: { seq: number }) {
    const startMs = Date.now();
    await wait.for({ ms: 180 });
    const endMs = Date.now();
    return { seq: input.seq, startMs, endMs };
  },
});

export const slowHeartbeatTask = task({
  id: "slow-heartbeat-job",
  leaseDurationSec: 15,
  async run(input: { waitMs: number }) {
    await wait.for({ ms: input.waitMs });
    return { completed: true };
  },
});
`
  );
}

describe("05 · Developer SDK and screenshot migration fixtures", () => {
  let cp: LocalControlPlaneHarness;
  let supServer: http.Server;
  let callbackProxy: http.Server;
  let targetCpBaseUrl = "";
  let tempRoot: string;
  let fixtureDir: string;
  const recordedHeartbeats: Array<{ runId: string; attemptId: string; valid: boolean }> = [];

  const API_KEY = "fixture-only-sdk-key";

  let deployed: Awaited<ReturnType<typeof deployProjectRelease>>;
  let envFilePath: string;
  let syncRes: Awaited<ReturnType<typeof syncSecretsFromEnvFile>>;

  beforeAll(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tp-sdk-dx-"));
    fixtureDir = path.join(tempRoot, "screenshot-fixture");
    scaffoldScreenshotProject(fixtureDir);

    supServer = createSupervisorServer({
      cacheDir: path.join(tempRoot, "sup-cache"),
      heartbeatIntervalMs: 250,
      onHeartbeat: (info) => recordedHeartbeats.push(info),
    });
    await new Promise<void>((resolve) => supServer.listen(0, "127.0.0.1", resolve));
    const supPort = (supServer.address() as AddressInfo).port;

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
          res.end(Buffer.from(await upstream.arrayBuffer()));
        } catch (err) {
          res.writeHead(502);
          res.end(String(err));
        }
      });
    });
    await new Promise<void>((resolve) => callbackProxy.listen(0, "127.0.0.1", resolve));
    const proxyPort = (callbackProxy.address() as AddressInfo).port;

    cp = await startLocalControlPlane({
      LOCAL_SUPERVISOR_URL: `http://127.0.0.1:${supPort}`,
      CONTROL_PLANE_CALLBACK_URL: `http://127.0.0.1:${proxyPort}`,
    });
    targetCpBaseUrl = cp.baseUrl;

    await cp.seedProjectAndKey({
      tenantId: "tenant_screenshot",
      projectId: "proj_screenshot_dx",
      environment: "staging",
      apiKey: API_KEY,
    });
    await cp.seedPoolAndRunner({
      poolId: "self-hosted:screenshot-vps",
      tenantId: "tenant_screenshot",
      kind: "self-hosted",
      allowedProjects: ["proj_screenshot_dx"],
      runnerId: "runner_screenshot_vps_1",
    });

    configure({
      apiUrl: cp.baseUrl,
      apiKey: API_KEY,
    });

    // All integration cases need this release and secret, even when run alone.
    deployed = await deployProjectRelease({
      projectRoot: fixtureDir,
      projectId: "proj_screenshot_dx",
      environment: "staging",
      apiUrl: cp.baseUrl,
      apiKey: API_KEY,
      setAsDefault: true,
    });
    envFilePath = path.join(tempRoot, ".env.staging");
    fs.writeFileSync(
      envFilePath,
      `# Local fixture values
SCREENSHOT_API_KEY="fixture-only-screenshot-value"
export EXTRA_FLAG=enabled # inline comment
`
    );
    syncRes = await syncSecretsFromEnvFile({
      apiUrl: cp.baseUrl,
      apiKey: API_KEY,
      envFilePath,
    });
  });

  afterAll(async () => {
    resetConfiguration();
    await cp?.dispose();
    callbackProxy?.close();
    supServer?.close();
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("SDK-1: Parses human durations & computes exact IANA timezone Cron (Asia/Shanghai, UTC, US DST)", () => {
    expect(parseDurationMs("500ms")).toBe(500);
    expect(parseDurationMs("25s")).toBe(25_000);
    expect(parseDurationMs("2m")).toBe(120_000);
    expect(parseDurationMs("1h30m")).toBe(5_400_000);
    expect(parseDurationSec("24h")).toBe(86_400);
    expect(parseDurationSec("3d")).toBe(259_200);
    expect(parseDurationSec("30d")).toBe(2_592_000);

    const baseNow = Date.parse("2027-01-01T00:00:00.000Z");
    expect(resolveDelayToEpochMs("25s", baseNow)).toBe(baseNow + 25_000);
    expect(resolveDelayToEpochMs("2027-01-05T12:00:00.000Z", baseNow)).toBe(
      Date.parse("2027-01-05T12:00:00.000Z")
    );

    // 09:00 Asia/Shanghai (UTC+8) MUST equal 01:00 UTC!
    const shanghaiFire = computeNextCronFireMs("0 9 * * *", baseNow, "Asia/Shanghai");
    expect(new Date(shanghaiFire).toISOString()).toBe("2027-01-01T01:00:00.000Z");

    // 09:00 UTC MUST equal 09:00 UTC
    const utcFire = computeNextCronFireMs("0 9 * * *", baseNow, "UTC");
    expect(new Date(utcFire).toISOString()).toBe("2027-01-01T09:00:00.000Z");

    // US DST spring-forward date (2027-03-14): 09:00 America/New_York is EDT (UTC-4) -> 13:00 UTC!
    const dstStart = Date.parse("2027-03-14T05:00:00.000Z");
    const nyDstFire = computeNextCronFireMs("0 9 * * *", dstStart, "America/New_York");
    expect(new Date(nyDstFire).toISOString()).toBe("2027-03-14T13:00:00.000Z");

    // Invalid timezone fails fast
    expect(() => computeNextCronFireMs("0 9 * * *", baseNow, "Mars/Olympus")).toThrow();
  });

  it("SDK-2: Standalone retry.onThrow, wait.for abortability & AsyncLocalStorage global logger", async () => {
    let attempts = 0;
    const val = await retry.onThrow(
      async () => {
        attempts++;
        if (attempts < 3) throw new Error("flaky");
        return "recovered";
      },
      { maxAttempts: 4, minTimeoutInMs: 5, maxTimeoutInMs: 20, randomize: false }
    );
    expect(val).toBe("recovered");
    expect(attempts).toBe(3);

    // AbortTaskRunError short-circuits retry.onThrow on attempt 1
    let abortAttempts = 0;
    await expect(
      retry.onThrow(
        async () => {
          abortAttempts++;
          throw new AbortTaskRunError("do not retry");
        },
        { maxAttempts: 5, minTimeoutInMs: 5 }
      )
    ).rejects.toThrow("do not retry");
    expect(abortAttempts).toBe(1);

    // wait.for respects AbortSignal immediately
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user_cancelled")), 25);
    await expect(wait.for({ seconds: 10, signal: ac.signal })).rejects.toThrow("user_cancelled");

    // Global logger routes to active AsyncLocalStorage runtime across nested async calls
    const captured: Array<{ level: string; msg: string; meta?: Record<string, unknown> }> = [];
    await runWithTaskRuntime(
      {
        runId: "run_s0_ctxtest",
        attemptId: "att_ctx",
        attemptNumber: 1,
        maxAttempts: 3,
        releaseId: "rel_1",
        idempotencyKey: "idem_1",
        attemptToken: "tok",
        controlPlaneUrl: "http://127.0.0.1:1",
        signal: new AbortController().signal,
        logger: {
          debug: (msg, meta) => captured.push({ level: "debug", msg, meta }),
          info: (msg, meta) => captured.push({ level: "info", msg, meta }),
          warn: (msg, meta) => captured.push({ level: "warn", msg, meta }),
          error: (msg, meta) => captured.push({ level: "error", msg, meta }),
        },
      },
      async () => {
        await Promise.resolve();
        logger.info("inside-deep-helper", { step: 1 });
      }
    );
    expect(captured).toEqual([{ level: "info", msg: "inside-deep-helper", meta: { step: 1 } }]);
  });

  it("SDK-3 + SDK-4: task.config.ts (dirs + external native pkg + test skip), secrets sync, & 3-level triggerAndWait chain", async () => {
    // 1. Build & inspect real bundle: skips *.test.ts, keeps mock-sharp-native external in depsBundle!
    const built = await buildProjectRelease({
      projectRoot: fixtureDir,
      projectId: "proj_screenshot_dx",
      environment: "staging",
    });

    expect(built.scan.diagnostics).toEqual([]); // pipeline.test.ts (importing next/headers) was skipped!
    expect(built.manifest.tasks.map((t) => t.id)).toContain("process-free-submissions");
    expect(built.manifest.tasks.find((t) => t.id === "process-free-submissions")?.timeoutSec).toBe(
      259_200
    );
    expect(built.manifest.tasks.find((t) => t.id === "take-screenshot")?.queueName).toBe("screenshots");
    expect(built.manifest.tasks.find((t) => t.id === "take-screenshot")?.queueConcurrencyLimit).toBe(1);
    expect(built.manifest.schedules).toEqual([
      expect.objectContaining({
        taskId: "daily-cn-digest",
        cron: "0 9 * * *",
        timezone: "Asia/Shanghai",
      }),
    ]);

    // Verify `mock-sharp-native` remained external in entry.mjs (not inlined!)
    const entryCode = fs.readFileSync(built.entryBundlePath, "utf8");
    expect(entryCode).toContain(`"mock-sharp-native"`);
    expect(entryCode).not.toContain("libvips-mock-v1");

    // 2. Deploy release & verify Asia/Shanghai Cron registered in SchedulerDO
    expect(deployed.reusedExisting).toBe(false);

    const schedRes = await fetch(`${cp.baseUrl}/v1/schedules`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    const schedData = (await schedRes.json()) as {
      schedules: Array<{ task_id: string; timezone: string; next_fire_ms: number }>;
    };
    const cnSched = schedData.schedules.find((s) => s.task_id === "daily-cn-digest")!;
    expect(cnSched.timezone).toBe("Asia/Shanghai");
    // 09:00 Asia/Shanghai is ALWAYS 01:00 UTC!
    expect(new Date(cnSched.next_fire_ms).getUTCHours()).toBe(1);
    expect(new Date(cnSched.next_fire_ms).getUTCMinutes()).toBe(0);

    // 3. Bulk-sync .env file using `syncSecretsFromEnvFile` (task-cli secrets sync)
    expect(parseEnvFile(fs.readFileSync(envFilePath, "utf8"))).toEqual({
      SCREENSHOT_API_KEY: "fixture-only-screenshot-value",
      EXTRA_FLAG: "enabled",
    });
    expect(syncRes.synced).toEqual(["EXTRA_FLAG", "SCREENSHOT_API_KEY"]);

    // 4. Execute full 3-level parent -> child -> 2 parallel grandchildren chain via `tasks.triggerAndWait()`!
    const result = await tasks.triggerAndWait("process-free-submissions", {
      urls: ["https://example.com"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const out = result.output as {
      processedCount: number;
      results: Array<{
        analyzeRunId: string;
        data: {
          screenshotRunId: string;
          screenshot: {
            thumb: { format: string; engine: string; width: number };
            hasApiKey: boolean;
          };
          enrichRunId: string;
          enriched: { summary: string; tries: number };
        };
      }>;
    };
    expect(out.processedCount).toBe(1);
    expect(out.results[0]!.data.screenshot.thumb.engine).toBe("libvips-mock-v1");
    expect(out.results[0]!.data.screenshot.thumb.width).toBe(1280); // Zod default applied!
    expect(out.results[0]!.data.screenshot.hasApiKey).toBe(true);
    expect(out.results[0]!.data.enriched.tries).toBe(2); // retry.onThrow succeeded on attempt 2

    // Verify parentRunId lineage recorded on Level 2 & Level 3 runs!
    const level2 = await runs.retrieve(out.results[0]!.analyzeRunId);
    expect(level2.parentRunId).toBe(result.runId);
    const level3Shot = await runs.retrieve(out.results[0]!.data.screenshotRunId);
    expect(level3Shot.parentRunId).toBe(out.results[0]!.analyzeRunId);
    expect(level3Shot.queueName).toBe("screenshots");

    // Verify global `logger.info` inside `src/trigger/utils/common-jobs.ts` was captured in R2 logs!
    const logsRes = await fetch(
      `${cp.baseUrl}/v1/runs/${encodeURIComponent(out.results[0]!.analyzeRunId)}/logs`,
      { headers: { authorization: `Bearer ${API_KEY}` } }
    );
    const logsData = (await logsRes.json()) as { entries: Array<{ message?: string }> };
    expect(
      logsData.entries.some((e) => e.message?.includes("common-jobs: child pipeline completed"))
    ).toBe(true);
  });

  it("SDK-5: schemaTask Zod rejection, AbortTaskRunError, catchError(skipRetrying), & onStartAttempt/onSuccess/onFailure hooks", async () => {
    // 1. Invalid Zod payload fails on attempt 1 with SCHEMA_VALIDATION_ERROR (zero retries wasted!)
    const badRes = await tasks.triggerAndWait("lifecycle-demo", { mode: "not-a-mode" });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error.code).toBe("SCHEMA_VALIDATION_ERROR");
      expect(badRes.error.retryable).toBe(false);
    }
    const badDetail = await runs.retrieve(badRes.runId);
    expect(badDetail.attemptCount).toBe(1);

    // 2. AbortTaskRunError fails on attempt 1 and triggers onStartAttempt + onFailure!
    const abortRes = await tasks.triggerAndWait("lifecycle-demo", { mode: "abort" });
    expect(abortRes.ok).toBe(false);
    if (!abortRes.ok) {
      expect(abortRes.error.code).toBe("ABORT_TASK_RUN");
      expect(abortRes.error.retryable).toBe(false);
    }
    const abortDetail = await runs.retrieve(abortRes.runId);
    expect(abortDetail.attemptCount).toBe(1);

    const abortArtRes = await fetch(`${cp.baseUrl}/v1/runs/${abortRes.runId}/artifacts`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    const abortArts = (await abortArtRes.json()) as {
      artifacts: Array<{ name: string; downloadUrl: string }>;
    };
    const abortHooksRaw = await (
      await fetch(abortArts.artifacts.find((a) => a.name === "hooks.json")!.downloadUrl)
    ).json();
    expect(abortHooksRaw).toEqual([
      "start:abort:en:att1",
      "run:abort",
      "failure:abort:AbortTaskRunError",
    ]);

    // 3. catchError({ skipRetrying: true }) skips remaining retries and runs onFailure!
    const skipRes = await tasks.triggerAndWait("lifecycle-demo", { mode: "skip-retry" });
    expect(skipRes.ok).toBe(false);
    const skipDetail = await runs.retrieve(skipRes.runId);
    expect(skipDetail.attemptCount).toBe(1);

    const skipArtRes = await fetch(`${cp.baseUrl}/v1/runs/${skipRes.runId}/artifacts`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    const skipArts = (await skipArtRes.json()) as {
      artifacts: Array<{ name: string; downloadUrl: string }>;
    };
    const skipHooksRaw = await (
      await fetch(skipArts.artifacts.find((a) => a.name === "hooks.json")!.downloadUrl)
    ).json();
    expect(skipHooksRaw).toEqual([
      "start:skip-retry:en:att1",
      "run:skip-retry",
      "catchError:skip-retry",
      "failure:skip-retry:Error",
    ]);

    // 4. Success path executes onStartAttempt -> run -> onSuccess with Zod default locale
    const okRes = await tasks.triggerAndWait("lifecycle-demo", { mode: "ok" });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.output).toEqual({ ok: true, locale: "en" });
    }
  });

  it("SDK-6: Human delay ('2h'/'24h'/'3d'), tags, runs.list({ status: ['DELAYED'] }) AsyncIterable & per-trigger idempotencyKeyTTL", async () => {
    const h3d = await tasks.trigger(
      "send-drip-email",
      { to: "day3@example.com", template: "day3" },
      { delay: "3d", tags: ["drip-email", "cohort:jan"] }
    );
    const h2h = await tasks.trigger(
      "send-drip-email",
      { to: "hour2@example.com", template: "hour2" },
      { delay: "2h", tags: ["drip-email", "cohort:jan"] }
    );
    const h24h = await tasks.trigger(
      "send-drip-email",
      { to: "day1@example.com", template: "day1" },
      { delay: "24h", tags: ["drip-email"] }
    );
    expect(h3d.status).toBe("scheduled");
    expect(h2h.status).toBe("scheduled");
    expect(h24h.status).toBe("scheduled");

    // AsyncIterable with DELAYED alias, tag filter, pageSize: 1 pagination & soonest-first ordering!
    const listed: Array<{ id: string; delayedUntil: Date | null; tags: string[]; taskIdentifier: string }> = [];
    for await (const r of runs.list({
      status: ["DELAYED"],
      tag: "drip-email",
      pageSize: 1,
      limit: 3,
    })) {
      listed.push({
        id: r.id,
        delayedUntil: r.delayedUntil,
        tags: r.tags,
        taskIdentifier: r.taskIdentifier,
      });
    }

    expect(listed.map((x) => x.id)).toEqual([h2h.id, h24h.id, h3d.id]);
    expect(listed[0]!.taskIdentifier).toBe("send-drip-email");
    expect(listed[0]!.delayedUntil).toBeInstanceOf(Date);
    expect(listed[0]!.tags).toContain("drip-email");

    // Per-trigger idempotencyKeyTTL: deduplicates while active, creates fresh run once expired!
    const first = await tasks.trigger(
      "send-drip-email",
      { to: "idem@example.com", template: "welcome" },
      { delay: "1h", idempotencyKey: "drip:welcome:user1", idempotencyKeyTTL: "2m" }
    );
    const dup = await tasks.trigger(
      "send-drip-email",
      { to: "idem@example.com", template: "welcome" },
      { delay: "1h", idempotencyKey: "drip:welcome:user1", idempotencyKeyTTL: "2m" }
    );
    expect(dup.deduplicated).toBe(true);
    expect(dup.id).toBe(first.id);

    // Expire the idempotency key and re-trigger -> creates a brand-new run!
    await fetch(`${cp.baseUrl}/v1/dev/run-alarm`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ forceExpireIdempotencyKey: "drip:welcome:user1" }),
    });
    const fresh = await tasks.trigger(
      "send-drip-email",
      { to: "idem@example.com", template: "welcome" },
      { delay: "1h", idempotencyKey: "drip:welcome:user1", idempotencyKeyTTL: "2m" }
    );
    expect(fresh.deduplicated).toBe(false);
    expect(fresh.id).not.toBe(first.id);
  });

  it("SDK-7: Named Queue concurrencyLimit: 1 serializes concurrent runs & Supervisor sends periodic lease heartbeats", async () => {
    // 1. Trigger 3 simultaneous jobs on `screenshotQueue` (concurrencyLimit: 1)
    const [r1, r2, r3] = await Promise.all([
      tasks.trigger("serialized-queue-job", { seq: 1 }),
      tasks.trigger("serialized-queue-job", { seq: 2 }),
      tasks.trigger("serialized-queue-job", { seq: 3 }),
    ]);

    const [res1, res2, res3] = await Promise.all([
      runs.wait<{ seq: number; startMs: number; endMs: number }>(r1.id),
      runs.wait<{ seq: number; startMs: number; endMs: number }>(r2.id),
      runs.wait<{ seq: number; startMs: number; endMs: number }>(r3.id),
    ]);
    expect(res1.ok && res2.ok && res3.ok).toBe(true);
    if (!res1.ok || !res2.ok || !res3.ok) return;

    const intervals = [res1.output, res2.output, res3.output].sort((a, b) => a.startMs - b.startMs);
    expect(intervals[1]!.startMs).toBeGreaterThanOrEqual(intervals[0]!.endMs - 25);
    expect(intervals[2]!.startMs).toBeGreaterThanOrEqual(intervals[1]!.endMs - 25);

    // 2. Verify Supervisor periodic lease heartbeat fires while a task runs!
    recordedHeartbeats.length = 0;
    const hbRes = await tasks.triggerAndWait("slow-heartbeat-job", { waitMs: 900 });
    expect(hbRes.ok).toBe(true);
    const matchingHeartbeats = recordedHeartbeats.filter((h) => h.runId === hbRes.runId);
    expect(matchingHeartbeats.length).toBeGreaterThanOrEqual(2);
    expect(matchingHeartbeats.every((h) => h.valid)).toBe(true);
  });

  it("SDK-8: SelfHostedAgent receives pool-scoped decrypted secrets & executes external depsBundle (while dev:* pool gets zero secrets)", async () => {
    // Store a pool-scoped secret allowed ONLY on `self-hosted:screenshot-vps`
    await fetch(`${cp.baseUrl}/v1/secrets/VPS_ONLY_SECRET`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({
        value: "vps_secret_ok",
        allowedPools: ["self-hosted:screenshot-vps"],
      }),
    });

    const agent = new SelfHostedAgent({
      poolWsUrl: `${cp.wsBaseUrl}/v1/pools/${encodeURIComponent("self-hosted:screenshot-vps")}/connect`,
      controlPlaneHttpUrl: cp.baseUrl,
      runnerId: "runner_screenshot_vps_1",
      runnerToken: "tok_vps",
      totalSlots: 2,
      capabilities: [],
      cacheDir: path.join(tempRoot, "vps-agent-cache"),
      executionMode: "process",
    });
    await agent.start();

    try {
      const vpsResult = await tasks.triggerAndWait(
        "take-screenshot",
        { url: "https://selfhosted.example.com" },
        { poolOverride: "self-hosted:screenshot-vps" }
      );
      expect(vpsResult.ok).toBe(true);
      if (!vpsResult.ok) return;

      const out = vpsResult.output as {
        thumb: { engine: string; source: string };
        hasApiKey: boolean;
        vpsSecret: string | null;
      };
      expect(out.thumb.engine).toBe("libvips-mock-v1");
      expect(out.hasApiKey).toBe(true);
      expect(out.vpsSecret).toBe("vps_secret_ok");

      // Verify managed `cloudflare` pool did NOT receive `VPS_ONLY_SECRET`
      const cfResult = await tasks.triggerAndWait(
        "take-screenshot",
        { url: "https://managed.example.com" },
        { poolOverride: "cloudflare" }
      );
      expect(cfResult.ok).toBe(true);
      if (cfResult.ok) {
        const cfOut = cfResult.output as { vpsSecret: string | null };
        expect(cfOut.vpsSecret).toBeNull();
      }
    } finally {
      await agent.stop();
    }

    // Verify `waitUntil` helper stays clean & unused warning free
    const check = await waitUntil(async () => true, 1_000);
    expect(check).toBe(true);
  });
});
