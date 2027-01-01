import { migrateLocalCatalog } from "./local-catalog.js";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import * as esbuild from "esbuild";
import { Miniflare } from "miniflare";
import { sha256Hex } from "../apps/control-plane/src/lib/auth.js";
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js";

/**
 * One-command 100% LOCAL isolated platform launcher (`npm run start:local`).
 *
 * - Stores local SQLite/D1/R2 state under `./.local-data` (gitignored, NEVER touches any Cloudflare account)
 * - Boots local RuntimeSupervisor for Managed Push execution
 * - Boots local Miniflare v4 Control Plane (Gateway + Console UI + SchedulerDO + PoolDO + InstanceDO)
 * - Seeds `proj_demo` (`staging` & `dev` envs) and default local API key `tp_local_dev_key`
 */
async function main(): Promise<void> {
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;

  const port = Number(process.env.PORT ?? "8787");
  const dataRoot = path.resolve(process.cwd(), ".local-data");
  const cacheDir = path.join(dataRoot, "supervisor-cache");
  const persistRoot = path.join(dataRoot, "miniflare-state");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(persistRoot, { recursive: true });

  // 1. Start local Managed RuntimeSupervisor
  const supServer = createSupervisorServer({ cacheDir });
  await new Promise<void>((resolve) => supServer.listen(0, "127.0.0.1", resolve));
  const supPort = (supServer.address() as AddressInfo).port;

  // 2. Bundle local Control Plane Worker in-memory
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

  // 3. Boot isolated local Miniflare v4 with persistent local storage
  const mf = new Miniflare({
    host: "127.0.0.1",
    port,
    resourcePersistencePath: persistRoot,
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
              name: "local-events-queue",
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
            CATALOG_DB: { type: "d1", id: "local-catalog-db" },
            ARTIFACTS_BUCKET: { type: "r2", name: "local-artifacts-bucket" },
            EVENTS_QUEUE: { type: "queue", name: "local-events-queue" },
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
            ENVIRONMENT: { type: "text", value: "development" },
            MANAGED_CONTAINER_ROUTE: { type: "text", value: "durable_object" },
            MANAGED_MAX_INSTANCES: { type: "text", value: "24" },
            LOCAL_RUNNER_AUTH_BYPASS: { type: "text", value: "1" },
            DEFAULT_SLEEP_AFTER_SEC: { type: "text", value: "60" },
            MAX_ALARM_BATCH_SIZE: { type: "text", value: "150" },
            HOT_RETENTION_DAYS: { type: "text", value: "7" },
            JWT_SIGNING_SECRET: { type: "text", value: "local-dev-only-signing-secret" },
            LOCAL_SUPERVISOR_URL: { type: "text", value: `http://127.0.0.1:${supPort}` },
            CONTROL_PLANE_CALLBACK_URL: { type: "text", value: `http://127.0.0.1:${port}` },
          },
        },
      },
    ],
  });

  await mf.ready;

  // 4. Apply D1 schema and seed default local workspace idempotently
  const db = await mf.getD1Database("CATALOG_DB");
  await migrateLocalCatalog(db);

  const now = Date.now();
  const apiKey = "tp_local_dev_key";
  const keyHash = await sha256Hex(apiKey);

  await db
    .prepare(
      `INSERT OR IGNORE INTO projects (project_id, tenant_id, name, primary_region, created_at_ms)
       VALUES ('proj_demo', 'tenant_local', 'Demo Invoice App', 'enam', ?)`
    )
    .bind(now)
    .run();

  for (const envName of ["staging", "dev"]) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO environments (project_id, environment, default_release_id, scheduler_shard_count, created_at_ms, updated_at_ms)
         VALUES ('proj_demo', ?, NULL, 1, ?, ?)`
      )
      .bind(envName, now, now)
      .run();
  }

  await db
    .prepare(
      `INSERT OR IGNORE INTO api_keys (key_id, tenant_id, project_id, environment, key_hash, scopes_json, status, created_at_ms)
       VALUES ('key_local_staging', 'tenant_local', 'proj_demo', 'staging', ?, '["*"]', 'active', ?)`
    )
    .bind(keyHash, now)
    .run();

  const devKeyHash = await sha256Hex("tp_local_dev_env_key");
  await db
    .prepare(
      `INSERT OR IGNORE INTO api_keys (key_id, tenant_id, project_id, environment, key_hash, scopes_json, status, created_at_ms)
       VALUES ('key_local_dev', 'tenant_local', 'proj_demo', 'dev', ?, '["*"]', 'active', ?)`
    )
    .bind(devKeyHash, now)
    .run();

  console.log(`
======================================================================
  FlareTask v0.2 — 100% Local Isolated Mode (Zero Cloud Impact)
======================================================================
  Console UI:       http://127.0.0.1:${port}/console
  Control Plane:    http://127.0.0.1:${port}
  Local Supervisor: http://127.0.0.1:${supPort}
  Staging API Key:  ${apiKey}
  Dev Env API Key:  tp_local_dev_env_key
  Local Data Dir:   ${dataRoot}

  Quick Commands (in another terminal):
    1) Deploy example Next.js tasks into local R2 + D1:
       npm run deploy:example

    2) Or run local hot-reload pull dev runner:
       npm run dev:example
======================================================================
`);

  const shutdown = async () => {
    console.log("\nShutting down local FlareTask...");
    supServer.close();
    await mf.dispose();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
