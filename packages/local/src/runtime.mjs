import { once } from "node:events"
import { createHash, randomBytes } from "node:crypto"
import { readFile, mkdir, writeFile, lstat } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { migrateLocalCatalog } from "../../../scripts/local-catalog.ts"

const dist = fileURLToPath(new URL(".", import.meta.url))
const classes = {
  SCHEDULER_DO: "SchedulerDO", POOL_DO: "PoolDO", INSTANCE_DO: "InstanceDO",
  MANAGED_INSTANCE_DO: "ManagedInstanceDO", MANAGED_CAPACITY_DO: "ManagedCapacityDO",
}
const mapEntries = (values, make) => Object.fromEntries(Object.entries(values).map(make))
const secret = () => randomBytes(32).toString("hex")

// Stored secrets and outstanding signed callbacks must survive a dev restart.
// The Dashboard credential is independent and rotates on every session.
async function localPersistentSecret(root, filename) {
  const file = path.join(root, filename)
  try { await writeFile(file, secret(), { flag: "wx", mode: 0o600 }) }
  catch (error) { if (error.code !== "EEXIST") throw error }
  const stat = await lstat(file)
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && (stat.mode & 0o077))) {
    throw new Error(`Protect the local ${filename} file or archive the session with npm run reset.`)
  }
  const key = (await readFile(file, "utf8")).trim()
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error(`Invalid local ${filename}. Restore your backup or run npm run reset.`)
  return key
}

export async function start(root, options = {}) {
  const {
    port = 0,
    strictPort = false,
    persistentKey = false,
    projectId = "proj_demo",
    environment = "staging",
  } = options
  // A static import would load undici before the launcher's Node.js check.
  const { Miniflare } = await import("miniflare")
  // The hosted entry point has an opt-in autostart flag. Never bind a public port here.
  delete process.env.SUPERVISOR_AUTOSTART
  const { createSupervisorServer } = await import("./supervisor.mjs")
  await mkdir(root, { recursive: true, mode: 0o700 })
  if ((await lstat(root)).isSymbolicLink()) throw new Error("The local state directory cannot be a symlink.")
  const ignoreFile = path.join(root, ".gitignore")
  try { await writeFile(ignoreFile, "*\n", { flag: "wx", mode: 0o600 }) }
  catch (err) { if (err.code !== "EEXIST") throw err }
  const cacheDir = path.join(root, "cache")
  await mkdir(cacheDir, { recursive: true })
  const server = createSupervisorServer({ cacheDir })
  let mf
  async function close() {
    try { await mf?.dispose() }
    finally {
      server.close()
      server.closeAllConnections()
    }
  }
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const signingKey = await localPersistentSecret(root, "signing-key")
    const settings = {
      ENVIRONMENT: "development", MANAGED_CONTAINER_ROUTE: "durable_object",
      MANAGED_MAX_INSTANCES: "8", DEFAULT_SLEEP_AFTER_SEC: "60", MAX_ALARM_BATCH_SIZE: "150",
      HOT_RETENTION_DAYS: "7", JWT_SIGNING_SECRET: signingKey,
      LOCAL_SUPERVISOR_URL: "http://127.0.0.1:" + server.address().port,
    }
    const contents = await readFile(path.join(dist, "worker.mjs"), "utf8")
    const makeMiniflare = (targetPort) => new Miniflare({
      host: "127.0.0.1", port: targetPort,
      resourcePersistencePath: path.join(root, "storage"),
      workers: [{ config: {
        name: "control-plane", compatibilityDate: "2026-12-29", compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "worker.mjs", modules: { "worker.mjs": { type: "esm", contents } } },
        triggers: [{ type: "queue", name: "events", maxBatchSize: 20, maxBatchTimeout: 1, maxRetries: 3 }],
        exports: mapEntries(classes, ([, value]) => [value, { type: "durable-object", storage: "sqlite" }]),
        env: {
          CATALOG_DB: { type: "d1", id: "local-catalog" },
          ARTIFACTS_BUCKET: { type: "r2", name: "local-artifacts" },
          EVENTS_QUEUE: { type: "queue", name: "events" },
          ...mapEntries(classes, ([name, exportName]) => [name, { type: "durable-object", worker: "control-plane", exportName }]),
          ...mapEntries(settings, ([name, value]) => [name, { type: "text", value }]),
        },
      } }],
    })
    let origin
    try {
      mf = makeMiniflare(port)
      origin = (await mf.ready).origin
    } catch (bindErr) {
      if (port > 0 && !strictPort) {
        await mf?.dispose().catch(() => {})
        mf = makeMiniflare(0)
        origin = (await mf.ready).origin
      } else {
        throw bindErr
      }
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Expected a loopback control plane.")
    const db = await mf.getD1Database("CATALOG_DB")
    await migrateLocalCatalog(db, dist)
    const now = Date.now()
    const key = persistentKey ? await localPersistentSecret(root, "dev-api-key") : secret()
    const hash = createHash("sha256").update(key).digest("hex")
    const statements = [
      db.prepare("INSERT OR IGNORE INTO projects (project_id,tenant_id,name,primary_region,created_at_ms) VALUES ('proj_demo','local','FlareTask Playground','enam',?)").bind(now),
      db.prepare("INSERT OR IGNORE INTO environments (project_id,environment,default_release_id,scheduler_shard_count,created_at_ms,updated_at_ms) VALUES ('proj_demo','staging',NULL,1,?,?)").bind(now, now),
    ]
    if (projectId !== "proj_demo" || environment !== "staging") {
      statements.push(
        db.prepare("INSERT OR IGNORE INTO projects (project_id,tenant_id,name,primary_region,created_at_ms) VALUES (?,'local',?,'enam',?)").bind(projectId, projectId, now),
        db.prepare("INSERT OR IGNORE INTO environments (project_id,environment,default_release_id,scheduler_shard_count,created_at_ms,updated_at_ms) VALUES (?,?,NULL,1,?,?)").bind(projectId, environment, now, now),
        db.prepare(`INSERT OR REPLACE INTO api_keys (key_id,tenant_id,project_id,environment,key_hash,scopes_json,status,created_at_ms) VALUES ('local_app','local',?,?,?,'["*"]','active',?)`).bind(projectId, environment, hash, now),
      )
    } else {
      statements.push(
        db.prepare(`INSERT OR REPLACE INTO api_keys (key_id,tenant_id,project_id,environment,key_hash,scopes_json,status,created_at_ms) VALUES ('playground','local','proj_demo','staging',?,'["*"]','active',?)`).bind(hash, now),
      )
    }
    await db.batch(statements)
    return { origin, key, projectId, environment, close }
  } catch (error) {
    await close()
    throw error
  }
}
