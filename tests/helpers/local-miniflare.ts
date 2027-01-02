import { migrateLocalCatalog } from "../../scripts/local-catalog.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as esbuild from "esbuild";
import { Miniflare, type MiniflareOptions } from "miniflare";
import { sha256Hex } from "../../apps/control-plane/src/lib/auth.js";

export interface LocalControlPlaneHarness {
  mf: Miniflare;
  baseUrl: string;
  wsBaseUrl: string;
  tempDir: string;
  /** Restart workerd on its original port. Reopen sockets and binding handles afterwards. */
  restart(): Promise<void>;
  seedProjectAndKey(params: {
    tenantId: string;
    projectId: string;
    environment: string;
    apiKey: string;
    primaryRegion?: string;
    shardCount?: number;
  }): Promise<void>;
  seedPoolAndRunner(params: {
    poolId: string;
    tenantId: string;
    kind: "self-hosted" | "dev";
    allowedProjects: string[];
    runnerId: string;
    arch?: string;
  }): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Boots a 100% LOCAL, EPHEMERAL, IN-MEMORY Miniflare v4 instance running the REAL
 * `apps/control-plane` Worker + SQLite Durable Objects (SchedulerDO, PoolDO, InstanceDO)
 * + Local D1 + Local R2 + Local Queues.
 *
 * SAFETY GUARANTEE:
 * - Zero remote Cloudflare API calls
 * - Never reads `~/.wrangler` or user Cloudflare credentials
 * - Cleans up all temporary files on `dispose()`
 */
export interface CompanionWorkerSpec {
  scriptCode: string;
  workerSha256: string;
}

export async function startLocalControlPlane(
  extraBindings: Record<string, string> = {},
  companionWorker?: CompanionWorkerSpec
): Promise<LocalControlPlaneHarness> {
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-mf-local-"));
  const built = await esbuild.build({
    entryPoints: [path.resolve(process.cwd(), "apps/control-plane/src/index.ts")],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    sourcemap: "inline",
  });
  const bundledCode = built.outputFiles[0]!.text;

  const textBindings: Record<string, { type: "text"; value: string }> = {
    ENVIRONMENT: { type: "text", value: "development" },
    MANAGED_CONTAINER_ROUTE: { type: "text", value: "durable_object" },
    MANAGED_MAX_INSTANCES: { type: "text", value: "24" },
    LOCAL_RUNNER_AUTH_BYPASS: { type: "text", value: "1" },
    DEFAULT_SLEEP_AFTER_SEC: { type: "text", value: "60" },
    MAX_ALARM_BATCH_SIZE: { type: "text", value: "150" },
    HOT_RETENTION_DAYS: { type: "text", value: "7" },
    JWT_SIGNING_SECRET: { type: "text", value: "local-test-only-signing-secret" },
  };
  for (const [k, v] of Object.entries(extraBindings)) {
    textBindings[k] = { type: "text", value: v };
  }

  const options: MiniflareOptions = {
    host: "127.0.0.1",
    port: 0,
    workers: [
      {
        config: {
          name: "control-plane",
          compatibilityDate: "2026-12-29",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "control-plane.mjs",
            modules: {
              "control-plane.mjs": { type: "esm", contents: bundledCode },
            },
          },
          triggers: [
            {
              type: "queue",
              name: "local-ephemeral-events-queue",
              maxBatchSize: 20,
              maxBatchTimeout: 1,
              maxRetries: 3,
            },
          ],
          exports: {
            SchedulerDO: { type: "durable-object", storage: "sqlite" },
            PoolDO: { type: "durable-object", storage: "sqlite" },
            InstanceDO: { type: "durable-object", storage: "sqlite" },
            ManagedInstanceDO: { type: "durable-object", storage: "sqlite" },
            ManagedCapacityDO: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            CATALOG_DB: { type: "d1", id: "local-ephemeral-catalog-db" },
            ARTIFACTS_BUCKET: { type: "r2", name: "local-ephemeral-artifacts-bucket" },
            EVENTS_QUEUE: { type: "queue", name: "local-ephemeral-events-queue" },
            SCHEDULER_DO: {
              type: "durable-object",
              worker: "control-plane",
              exportName: "SchedulerDO",
            },
            POOL_DO: {
              type: "durable-object",
              worker: "control-plane",
              exportName: "PoolDO",
            },
            INSTANCE_DO: {
              type: "durable-object",
              worker: "control-plane",
              exportName: "InstanceDO",
            },
            MANAGED_INSTANCE_DO: {
              type: "durable-object",
              worker: "control-plane",
              exportName: "ManagedInstanceDO",
            },
            MANAGED_CAPACITY_DO: {
              type: "durable-object",
              worker: "control-plane",
              exportName: "ManagedCapacityDO",
            },
            ...(companionWorker
              ? {
                  WORKER_EXECUTOR: {
                    type: "worker" as const,
                    worker: "worker-executor",
                  },
                }
              : {}),
            ...textBindings,
          },
        },
      },
      ...(companionWorker
        ? [
            {
              config: {
                name: "worker-executor",
                compatibilityDate: "2026-12-29",
                compatibilityFlags: ["nodejs_compat"],
                manifest: {
                  mainModule: "worker-entry.mjs",
                  modules: {
                    "worker-entry.mjs": { type: "esm" as const, contents: companionWorker.scriptCode },
                  },
                },
                env: {
                  CONTROL_PLANE: {
                    type: "worker" as const,
                    worker: "control-plane",
                  },
                  FLARETASK_WORKER_SHA256: {
                    type: "text" as const,
                    value: companionWorker.workerSha256,
                  },
                },
              },
            },
          ]
        : []),
    ],
  };

  const mf = new Miniflare(options);
  const readyUrl = await mf.ready;
  const baseUrl = readyUrl.toString().replace(/\/+$/, "");
  const wsBaseUrl = baseUrl.replace(/^http/, "ws");

  const db = await mf.getD1Database("CATALOG_DB");
  await migrateLocalCatalog(db);

  return {
    mf,
    baseUrl,
    wsBaseUrl,
    tempDir,
    async restart() {
      await mf.setOptions({ ...options, port: Number(readyUrl.port) });
      await mf.ready;
    },
    async seedProjectAndKey({
      tenantId,
      projectId,
      environment,
      apiKey,
      primaryRegion = "enam",
      shardCount = 1,
    }) {
      const d1 = await mf.getD1Database("CATALOG_DB");
      const now = Date.now();
      const keyHash = await sha256Hex(apiKey);
      await d1
        .prepare(
          `INSERT OR IGNORE INTO projects (project_id, tenant_id, name, primary_region, created_at_ms)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(projectId, tenantId, projectId, primaryRegion, now)
        .run();
      await d1
        .prepare(
          `INSERT OR REPLACE INTO environments (project_id, environment, default_release_id, scheduler_shard_count, created_at_ms, updated_at_ms)
           VALUES (?, ?, NULL, ?, ?, ?)`
        )
        .bind(projectId, environment, shardCount, now, now)
        .run();
      await d1
        .prepare(
          `INSERT OR REPLACE INTO api_keys (key_id, tenant_id, project_id, environment, key_hash, scopes_json, status, created_at_ms)
           VALUES (?, ?, ?, ?, ?, '["*"]', 'active', ?)`
        )
        .bind(`key_${projectId}_${environment}`, tenantId, projectId, environment, keyHash, now)
        .run();
    },
    async seedPoolAndRunner({
      poolId,
      tenantId,
      kind,
      allowedProjects,
      runnerId,
      arch = "linux/amd64",
    }) {
      const d1 = await mf.getD1Database("CATALOG_DB");
      const now = Date.now();
      await d1
        .prepare(
          `INSERT OR IGNORE INTO resource_pools (pool_id, tenant_id, kind, name, allowed_projects_json, max_concurrency, created_at_ms)
           VALUES (?, ?, ?, ?, ?, 100, ?)`
        )
        .bind(poolId, tenantId, kind, poolId, JSON.stringify(allowedProjects), now)
        .run();
      await d1
        .prepare(
          `INSERT OR REPLACE INTO runners (runner_id, pool_id, tenant_id, runner_kind, token_hash, arch, capabilities_json, status, created_at_ms)
           VALUES (?, ?, ?, ?, 'test_hash', ?, '[]', 'active', ?)`
        )
        .bind(runnerId, poolId, tenantId, kind, arch, now)
        .run();
    },
    async dispose() {
      await mf.dispose();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}
