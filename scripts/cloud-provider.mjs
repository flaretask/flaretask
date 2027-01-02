import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// Scripts run both from the source checkout and from the installed CLI's dist/cloud.
const here = dirname(fileURLToPath(import.meta.url));
const packaged = basename(here) === "cloud";
export const root = packaged ? process.cwd() : dirname(here);
const control = packaged ? here : join(root, "apps", "control-plane");
const runtime = packaged ? here : join(root, "apps", "runtime-supervisor");
const workerEntry = packaged ? join(here, "worker.mjs") : join(control, "src/index.ts");
const deployer = new URL(packaged ? "../deployer.js" : "../packages/cli/dist/deployer.js", import.meta.url);
const resolveDependency = createRequire(import.meta.url).resolve;
export const cli = join(dirname(resolveDependency("wrangler/package.json")), "bin", "wrangler.js");
export const managedImage = "cloudflare/debian-trixie";
const object = "platform/supervisor/runtime-supervisor.mjs";
export const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// Never include request payloads, Cloudflare responses, subprocess logs or config contents in errors.
export class CloudError extends Error {}
export function check(ok, message) {
  if (!ok) throw new CloudError(message);
}

// Compile once when packaging the CLI. Ship only these bundles and production bindings.
export async function compileCloud() {
  const { build } = await import("esbuild");
  const bundle = { absWorkingDir: root, bundle: true, write: false, format: "esm", logLevel: "silent", legalComments: "inline" };
  const worker = await build({
    ...bundle, entryPoints: [workerEntry], metafile: true,
    platform: "neutral", mainFields: ["module", "main"], conditions: ["workerd", "worker", "browser"],
    target: "es2022", external: ["cloudflare:*", "node:*"],
  });
  const exports = Object.values(worker.metafile.outputs).flatMap(output => output.exports);
  const { compatibility_date, compatibility_flags, durable_objects, migrations } = readTemplate();
  const classes = migrations.flatMap(migration => migration.new_sqlite_classes ?? []);
  check(exports.includes("default") && durable_objects.bindings.every(binding =>
    exports.includes(binding.class_name) && classes.includes(binding.class_name)),
  "Check Worker exports and Durable Object migrations in the control-plane template.");
  const supervisor = await build({
    ...bundle, entryPoints: [join(runtime, "src/index.ts")], platform: "node", target: "node22",
    banner: { js: 'import { createRequire as _require } from "node:module"; const require = _require(import.meta.url);' },
  });
  return { worker: worker.outputFiles[0].contents, supervisor: supervisor.outputFiles[0].contents,
    template: { compatibility_date, compatibility_flags, durable_objects, migrations } };
}

export async function buildSupervisor(state) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  check(major > 22 || major === 22 && minor >= 19, "Use Node.js 22.19 or newer.");
  check(existsSync(cli) && existsSync(deployer) && existsSync(workerEntry), packaged
    ? "Missing deployment files. Run npm install in your project and try again."
    : "Install the workspace with npm ci and run npm run build first.");
  check(existsSync(join(runtime, "Dockerfile.managed-node22")) &&
    readdirSync(join(control, "migrations")).some(name => name.endsWith(".sql")), "Missing managed Dockerfile or D1 migrations.");
  try {
    const supervisor = packaged ? readFileSync(join(here, "supervisor.mjs")) : (await compileCloud()).supervisor;
    if (state) {
      // Validate the generated Wrangler deployment with inert identifiers. A
      // synthetic digest avoids starting Docker or resolving a live registry.
      const account = "0".repeat(32);
      const config = workerConfig({
        names: state.names, cap: state.cap, account, subdomain: "preview",
        ids: { db: "00000000-0000-0000-0000-000000000000" },
        image: state.image === managedImage ? managedImage :
          "registry.cloudflare.com/" + account + "/offline@sha256:" + "0".repeat(64),
      });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^CLOUDFLARE_/i.test(key)));
      wrangler(["deploy", "--dry-run"], { env, config });
    }
    return supervisor;
  } catch (error) {
    if (error instanceof CloudError) throw error;
    throw new CloudError(packaged ? "Could not load the deployment tools. Run npm install in your project and try again."
      : "Could not bundle Worker or Supervisor. Rebuild the workspace and check the installed dependencies.");
  }
}

function readTemplate() {
  if (packaged) return JSON.parse(readFileSync(join(here, "template.json"), "utf8"));
  return JSON.parse(readFileSync(join(control, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
}

export function workerConfig(state) {
  const { account, names, ids, subdomain, cap, image } = state;
  // Copy only the required runtime declarations. No test configuration or account routes are imported.
  const source = readTemplate();
  return {
    name: names.worker, account_id: account, main: workerEntry,
    compatibility_date: source.compatibility_date, compatibility_flags: source.compatibility_flags,
    workers_dev: true, preview_urls: false, send_metrics: false,
    vars: {
      ENVIRONMENT: "production", CONTROL_PLANE_CALLBACK_URL: `https://${names.worker}.${subdomain}.workers.dev`,
      MANAGED_CONTAINER_ROUTE: "durable_object", MANAGED_MAX_INSTANCES: String(cap),
      ...(image === managedImage ? { MANAGED_BASE_IMAGE: image } : {}),
      ...(state.supervisor ? { SUPERVISOR_EXPECTED_SHA256: state.supervisor } : {}),
      DEFAULT_SLEEP_AFTER_SEC: "60", ADAPTIVE_IDLE_SLEEP_SEC: "10", MAX_ALARM_BATCH_SIZE: "150", HOT_RETENTION_DAYS: "7",
    },
    ...(state.workerExecutorDeployed
      ? { services: [{ binding: "WORKER_EXECUTOR", service: `${names.worker}-exec` }] }
      : {}),
    d1_databases: [{
      binding: "CATALOG_DB", database_name: names.db, database_id: ids.db,
      migrations_dir: "migrations",
    }],
    r2_buckets: [{ binding: "ARTIFACTS_BUCKET", bucket_name: names.bucket }],
    queues: {
      producers: [{ binding: "EVENTS_QUEUE", queue: names.queue }],
      consumers: [{ queue: names.queue, max_batch_size: 50, max_batch_timeout: 5, max_retries: 5 }],
    },
    durable_objects: source.durable_objects, migrations: source.migrations,
    containers: [{
      name: names.app, class_name: "ManagedInstanceDO", scheduling_policy: "durable_object",
      ...(image === managedImage ? {} : {
        images: { node22_slim: image ? { image } : { dockerfile: "./image/Dockerfile" } },
      }),
    }],
  };
}

function wrangler(args, { env, config, signingFile }) {
  const dir = mkdtempSync(join(tmpdir(), "flaretask-"));
  try {
    // A dedicated Docker build context and config keep project files and saved credentials out of images.
    mkdirSync(join(dir, "image"));
    mkdirSync(join(dir, "docker"));
    cpSync(join(control, "migrations"), join(dir, "migrations"), { recursive: true });
    writeFileSync(join(dir, "image/Dockerfile"), readFileSync(join(runtime, "Dockerfile.managed-node22")));
    const file = join(dir, "wrangler.json");
    // Keep the installed bundle independent of project .env, tsconfig and Wrangler files.
    if (packaged && config.main === workerEntry) {
      cpSync(workerEntry, join(dir, "worker.mjs"));
      config = { ...config, main: "./worker.mjs" };
    }
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    const inherit = ["PATH", "Path", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot",
      "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];
    const result = spawnSync(process.execPath, [cli, ...args, "--config", file,
      ...(signingFile ? ["--secrets-file", signingFile] : [])], {
      cwd: dir, windowsHide: true, shell: false, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
      timeout: 900_000, stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...Object.fromEntries(inherit.filter(k => env[k]).map(k => [k, env[k]])),
        DOCKER_CONFIG: join(dir, "docker"), CI: "true", WRANGLER_SEND_METRICS: "false",
        WRANGLER_LOG_PATH: join(dir, "wrangler.log"), WRANGLER_HIDE_BANNER: "true",
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false", CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
      },
    });
    check(result.status === 0, args.includes("--dry-run")
      ? "The local Cloudflare deployment check failed. Check your Node.js version and run npm install before retrying."
      : `Wrangler ${args[0]} failed. Check Cloudflare permissions and account limits before retrying.`);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The management token is sent only to this fixed origin. The project key goes only to the verified Worker.
export function cloudProvider(state, env, { fetchImpl = globalThis.fetch, invoke = wrangler } = {}) {
  const { account, names, ids } = state;
  const accountUrl = `https://api.cloudflare.com/client/v4/accounts/${account}`;
  const paths = {
    db: () => "/d1/database/" + (ids.db ?? names.db),
    queue: () => "/queues/" + ids.queue,
    bucket: () => "/r2/buckets/" + names.bucket,
    worker: () => "/workers/workers/" + names.worker,
    app: () => "/containers/applications/" + ids.app,
  };
  async function http(url, options, label, missing = false, hint = "Check the account, resource and token permissions.") {
    const res = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(45_000) })
      .catch(() => { throw new CloudError(label + " failed or timed out. Verify connectivity and remote state."); });
    if (missing && res.status === 404) return null;
    check(res.ok, `${label} failed (HTTP ${res.status}). ${hint}`);
    return res;
  }
  async function request(path, method = "GET", data, missing = false, binary = false) {
    const label = `Cloudflare ${method} ${path.split("?")[0]}`;
    const hint = path === "/workers/subdomain" ? "Check your workers.dev address and permissions in Cloudflare → Workers & Pages."
      : path === "/containers/me" ? "Check that your Cloudflare account has Workers Paid and permission to use Containers."
      : path.startsWith("/r2/buckets") ? "Check that R2 storage is enabled and that you have permission to access it."
      : undefined;
    const res = await http(accountUrl + path, {
      method, headers: { authorization: "Bearer " + env.CLOUDFLARE_API_TOKEN,
        "content-type": binary ? "application/javascript" : "application/json" },
      body: binary ? data : JSON.stringify(data),
    }, label, missing, hint);
    if (!res) return null;
    if (binary) return new Uint8Array(await res.arrayBuffer());
    if (res.status === 204) return true;
    const body = await res.json().catch(() => null);
    check(body?.success === true, label + " returned an unexpected response.");
    return body.result;
  }
  async function lookup(kind) {
    if (kind === "queue" || kind === "app") {
      const field = kind === "queue" ? "queue_name" : "name";
      const path = kind === "queue" ? "/queues" : "/containers/applications";
      const rows = await request(path + "?name=" + names[kind]);
      check(Array.isArray(rows), "Unexpected " + kind + " list.");
      const matches = rows.filter(row => row[field] === names[kind]);
      check(matches.length <= 1, "Ambiguous " + kind + " name.");
      if (!matches.length) return null;
      const item = matches[0];
      if (kind === "app") {
        check(item.scheduling_policy === "durable_object" && item.durable_objects?.namespace_id === item.id,
          "Container policy or namespace does not match.");
      }
      return item;
    }
    const row = await request(paths[kind](), "GET", undefined, true);
    if (row) check(row.name === names[kind], "Unexpected resource name for " + kind + ".");
    return row;
  }
  const config = () => workerConfig(state);
  const registry = args => invoke(["containers", "images", ...args], { env, config: { account_id: account } });
  const supervisor = () => paths.bucket() + "/objects/" + object;
  const projectPrefix = `tenants/${names.tenant}/projects/${names.project}/`;
  const isProjectObject = key => {
    if (typeof key !== "string" || !key.startsWith(projectPrefix)) return false;
    const rel = key.slice(projectPrefix.length);
    return /^bundles\/(?:code|deps-linux-amd64|deps-linux-arm64)\/[0-9a-f]{64}\.tar\.gz$/.test(rel) ||
      /^bundles\/worker\/[0-9a-f]{64}\.mjs$/.test(rel) ||
      /^logs\/run_s\d+_[a-z0-9]{12,32}\/[a-zA-Z0-9_-]{1,64}\/[0-9]{10,16}-[0-9a-f]{8}\.ndjson$/.test(rel) ||
      /^inputs\/[0-9a-f]{64}\.json$/.test(rel) ||
      /^runs\/run_s\d+_[a-z0-9]{12,32}\/attempts\/[a-zA-Z0-9_-]{1,64}\/(?!\.+$)[a-zA-Z0-9._-]{1,256}$/.test(rel);
  };
  async function query(sql, params = []) {
    const result = await request(paths.db() + "/query", "POST", { sql, params });
    check(result?.[0]?.success === true, "D1 initialization or schema check failed.");
    return result[0].results;
  }
  async function registerKey(id, keyHash, target = {}) {
    const targetTenant = target.tenantId ?? names.tenant;
    const targetProject = target.projectId ?? names.project;
    const targetEnv = target.environment ?? "production";
    const scopes = [
      "releases:read", "releases:write",
      "runs:read", "runs:write", "runs:input:read",
      "secrets:read", "secrets:write",
      "runners:revoke",
    ];
    await query("INSERT OR IGNORE INTO api_keys(key_id,tenant_id,project_id,environment,key_hash,scopes_json,status,created_at_ms) VALUES (?,?,?,?,?,?,'active',?)",
      [id, targetTenant, targetProject, targetEnv, keyHash,
        JSON.stringify(scopes), Date.now()]);
    const rows = await query(`SELECT k.key_id FROM api_keys k
      JOIN projects p ON k.project_id=p.project_id AND k.tenant_id=p.tenant_id
      JOIN environments e ON k.project_id=e.project_id AND e.environment=k.environment
      WHERE k.key_id=? AND k.key_hash=? AND k.tenant_id=? AND k.project_id=?
        AND k.environment=? AND k.status='active'`,
      [id, keyHash, targetTenant, targetProject, targetEnv]);
    check(rows.length === 1, "D1 key conflicts with an existing or revoked credential. No records replaced.");
  }
  return {
    lookup,
    registerKey,
    async revokeKey(id, hash) {
      const where = "key_id=? AND key_hash=? AND tenant_id=? AND project_id=? AND environment='production'";
      const params = [id, hash, names.tenant, names.project];
      await query("UPDATE api_keys SET status='revoked' WHERE " + where + " AND status='active'", params);
      const rows = await query("SELECT status FROM api_keys WHERE " + where, params);
      check(rows?.[0]?.status === "revoked", "Could not verify revocation of this project key.");
    },
    async preflight() {
      const { subdomain } = await request("/workers/subdomain", "GET", undefined, true) ?? {};
      check(/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.test(subdomain ?? ""),
        "Open Workers & Pages in the Cloudflare dashboard and set a workers.dev address for this account. Then retry.");
      await request("/containers/me");
      return subdomain;
    },
    async create(kind) {
      if (kind === "db") return request("/d1/database", "POST", { name: names.db });
      if (kind === "bucket") return request("/r2/buckets", "POST", { name: names.bucket });
      if (kind === "queue") return request("/queues", "POST", { queue_name: names.queue });
      throw new CloudError("Invalid creation target.");
    },
    // Cloudflare rejects Worker deletion while it consumes a Queue (10064).
    // Only detach this deployment's binding. Refuse shared or truncated inventories.
    async detachQueueConsumer(workerPresent) {
      const queue = await request(paths.queue());
      check(queue?.queue_id === ids.queue && queue.queue_name === names.queue, "Queue identity changed during cleanup.");
      const { consumers, producers } = queue;
      check(Array.isArray(consumers) && consumers.length === queue.consumers_total_count && consumers.length <= 1 &&
        Array.isArray(producers) && producers.length === queue.producers_total_count &&
        [...consumers, ...producers].every(row => row.type === "worker" && row.script === names.worker),
        "Unexpected Queue consumers or producers. Inspect queue bindings before cleanup.");
      if (consumers.length === 0) return;
      const id = consumers[0].consumer_id;
      check(workerPresent && typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id),
        "Unverified Queue consumer. Check the Worker and consumer identity before cleanup.");
      await request(paths.queue() + "/consumers/" + id, "DELETE");
    },
    remove: kind => request(paths[kind](), "DELETE"),
    async inspectProjectFiles() {
      const files = new Map();
      const seenCursors = new Set();
      let cursor = "";
      for (let page = 0; ; page++) {
        check(page < 100, "Could not verify a complete list of deployment files. Inspect the R2 bucket before removing this project.");
        const qs = cursor ? `?limit=1000&cursor=${encodeURIComponent(cursor)}` : "?limit=1000";
        const res = await http(accountUrl + paths.bucket() + "/objects" + qs, {
          headers: { authorization: "Bearer " + env.CLOUDFLARE_API_TOKEN },
        }, "Reading deployment files");
        const body = await res.json().catch(() => null);
        const rows = body?.result;
        const info = body?.result_info;
        const hasNext = Array.isArray(rows) && rows.length === 1000 && info?.is_truncated === true &&
          typeof info.cursor === "string" && info.cursor.length > 0 && !seenCursors.has(info.cursor);
        const isLast = Array.isArray(rows) && rows.length < 1000 &&
          (info == null || (!info.is_truncated && !info.cursor));
        check(body?.success === true && (hasNext || isLast) &&
          !body.cursor && !body.truncated && !body.is_truncated &&
          !body.has_more && !body.continuation_token && !res.headers.has("link"),
        "Could not verify a complete list of deployment files. Inspect the R2 bucket before removing this project.");
        for (const row of rows) {
          const key = row?.key;
          check((key === object || isProjectObject(key)) && !files.has(key) &&
            (row.etag === undefined || typeof row.etag === "string") &&
            (row.size === undefined || (Number.isSafeInteger(row.size) && row.size >= 0)),
          "Unexpected files in this deployment's R2 bucket. Back up and remove other files yourself before retrying.");
          files.set(key, JSON.stringify([row.etag, row.size]));
        }
        if (!hasNext) break;
        seenCursors.add(info.cursor);
        cursor = info.cursor;
      }
      const hasSupervisor = files.delete(object);
      return { bundles: files, hasSupervisor };
    },
    removeBundle(key) {
      check(isProjectObject(key), "Only this project's files can be removed.");
      return request(paths.bucket() + "/objects/" + key, "DELETE", undefined, false, true);
    },
    async supervisorHash() {
      const bytes = await request(supervisor(), "GET", undefined, true, true);
      return bytes && sha(bytes);
    },
    upload: bytes => request(supervisor(), "PUT", bytes, false, true),
    removeSupervisor: () => request(supervisor(), "DELETE", undefined, false, true),
    async tags() {
      if (state.image) return [];
      const repos = JSON.parse(registry(["list", "--json", "--filter", names.repo]));
      const tags = repos.filter(r => r.name === names.repo).flatMap(r => r.tags);
      check(tags.every(tag => /^wrangler-[a-z0-9]+$/.test(tag)), "Unrecognized image tag in deployment repository.");
      return tags;
    },
    removeTag: tag => registry(["delete", names.repo + ":" + tag, "--skip-confirmation"]),
    migrate: () => invoke(["d1", "migrations", "apply", "CATALOG_DB", "--remote", "--force"], { env, config: config() }),
    deploy: signingFile => invoke(["deploy"], { env, config: config(), signingFile }),
    deployWorkerExecutor(bundleBuffer, workerSha256) {
      const execName = names.executorWorker ?? `${names.worker}-exec`;
      const source = readTemplate();
      const execDir = mkdtempSync(join(tmpdir(), "flaretask-exec-"));
      try {
        const entryFile = join(execDir, "worker-entry.mjs");
        writeFileSync(entryFile, bundleBuffer);
        const execConfig = {
          name: execName,
          account_id: account,
          main: entryFile,
          compatibility_date: source.compatibility_date,
          compatibility_flags: ["nodejs_compat"],
          workers_dev: false,
          preview_urls: false,
          send_metrics: false,
          limits: { cpu_ms: 300_000 },
          vars: {
            FLARETASK_WORKER_SHA256: workerSha256,
            CONTROL_PLANE_CALLBACK_URL: `https://${names.worker}.${state.subdomain}.workers.dev`,
          },
          services: [{ binding: "CONTROL_PLANE", service: names.worker }],
        };
        return invoke(["deploy"], { env, config: execConfig });
      } finally {
        rmSync(execDir, { recursive: true, force: true });
      }
    },
    removeWorkerExecutor: () =>
      request("/workers/scripts/" + (names.executorWorker ?? `${names.worker}-exec`) + "?force=true", "DELETE", undefined, true),
    async seed(keyHash) {
      const now = Date.now();
      await query("INSERT OR IGNORE INTO projects(project_id,tenant_id,name,created_at_ms) VALUES (?,?,?,?)",
        [names.project, names.tenant, state.projectSlug ?? names.project, now]);
      await query("INSERT OR IGNORE INTO environments(project_id,environment,created_at_ms,updated_at_ms) VALUES (?,?,?,?)",
        [names.project, "production", now, now]);
      await registerKey(names.key, keyHash);
    },
    async ensureTarget({ projectId = names.project, projectName = projectId, environment = "production", keyId, keyHash }) {
      const now = Date.now();
      await query("INSERT INTO projects(project_id,tenant_id,name,created_at_ms) VALUES (?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET name=excluded.name WHERE projects.tenant_id=excluded.tenant_id",
        [projectId, names.tenant, projectName, now]);
      await query("INSERT OR IGNORE INTO environments(project_id,environment,created_at_ms,updated_at_ms) VALUES (?,?,?,?)",
        [projectId, environment, now, now]);
      await registerKey(keyId, keyHash, { tenantId: names.tenant, projectId, environment });
    },
    async listCatalogProjects() {
      const projects = await query("SELECT project_id, tenant_id, name FROM projects ORDER BY created_at_ms ASC");
      const environments = await query("SELECT project_id, environment, default_release_id FROM environments ORDER BY created_at_ms ASC");
      return { projects, environments };
    },
    async health(key) {
      const url = config().vars.CONTROL_PLANE_CALLBACK_URL;
      const getWithPropagationRetry = async (targetUrl, options, label) => {
        for (let attempt = 0; ; attempt++) {
          let res;
          try {
            res = await fetchImpl(targetUrl, { ...options, redirect: "error", signal: AbortSignal.timeout(45_000) });
          } catch {
            if (attempt >= 4) {
              throw new CloudError(label + " failed or timed out. Verify connectivity and remote state.");
            }
            await delay(2_000 * (attempt + 1));
            continue;
          }
          if (res.ok) return res;
          const status = res.status;
          await res.body?.cancel().catch(() => {});
          if (attempt >= 4 || (status < 500 && ![404, 408, 429].includes(status))) {
            throw new CloudError(`${label} failed (HTTP ${status}). Check the account, resource and token permissions.`);
          }
          await delay(2_000 * (attempt + 1));
        }
      };
      const status = await (await getWithPropagationRetry(url + "/healthz", {}, "Worker health check")).json();
      check(status.ok === true && status.env === "production", "Worker is not in production mode.");
      const auth = { headers: { authorization: "Bearer " + key } };
      for (const [path, field] of [["/v1/releases", "releases"], ["/v1/runs?limit=1", "runs"]]) {
        const body = await (await getWithPropagationRetry(url + path, auth, "Authenticated " + field + " check")).json();
        check(Array.isArray(body[field]), "Unexpected " + field + " response.");
      }
    },
    async smoke(apiKey, dir, log) {
      const projectRoot = mkdtempSync(join(dir, "probe-"));
      let step = "prepare the cloud check";
      try {
        const { deployProjectRelease } = await import(deployer.href);
        const { createTasksClient } = await import("@flaretask/sdk");
        mkdirSync(join(projectRoot, "workers"));
        writeFileSync(join(projectRoot, "package.json"), '{"private":true,"type":"module"}');
        writeFileSync(join(projectRoot, "workers/smoke.ts"), `
          import { task } from ${JSON.stringify(resolveDependency("@flaretask/sdk").replaceAll("\\", "/"))};
          export const smoke = task({
            id: "flaretask.smoke", pool: "cloudflare",
            // A brand new Container app can take a few seconds to accept its
            // first start. Keep retries on the same harmless run and release.
            retry: { maxAttempts: 4, initialDelayMs: 4000, maxDelayMs: 16000, randomize: false },
            runtime: "${state.image === managedImage ? "node24-slim" : "node22-slim"}",
            async run(input: { value: number }) { return input.value * 2; }
          });`);
        const apiUrl = config().vars.CONTROL_PLANE_CALLBACK_URL;
        const client = { apiUrl, apiKey, fetchImpl: async (url, init) => {
          check(new URL(url).origin === apiUrl, "Unexpected smoke check destination.");
          // A new workers.dev endpoint can take time to propagate. Only retry
          // this dedicated check, with identical artifacts, release and run key.
          for (let attempt = 0; ; attempt++) {
            const response = await fetchImpl(url, { ...init, redirect: "error",
              signal: AbortSignal.any([AbortSignal.timeout(40_000), ...(init?.signal ? [init.signal] : [])]) })
              .catch(() => null);
            if (response?.ok) return response;
            const status = response?.status;
            await response?.body?.cancel();
            if (attempt >= 3 || init?.signal?.aborted || (status && status < 500 && ![404, 408, 429].includes(status))) {
              throw new CloudError("Could not " + step + (status ? " (HTTP " + status + ")" : " (connection failed)") +
                ". Check the project Dashboard and your connection, then retry from this folder.");
            }
            log("Waiting for the new cloud endpoint. Retrying the check…");
            await delay(1000 * 2 ** attempt, undefined, { signal: init?.signal });
          }
        } };
        step = "upload the test task";
        const { releaseId } = await deployProjectRelease({
          ...client, projectRoot, outDir: join(projectRoot, "dist"), projectId: names.project,
          environment: "production", setAsDefault: false,
        });
        const sdk = createTasksClient({ ...client, preferredReleaseId: releaseId, defaultReleaseMode: "strict" });
        step = "start the test run";
        const { runId } = await sdk.trigger("flaretask.smoke", { value: 21 }, { idempotencyKey: randomUUID() });
        step = "read the test result";
        log("Waiting for managed smoke run " + runId);
        const result = await sdk.waitForRun(runId, { maxWaitMs: 120_000 });
        // Print only known codes. Runtime error text may contain private URLs or secrets.
        if (!result.ok) {
          switch (result.error?.code) {
            case "CONTAINER_IMAGE_NOT_FOUND":
              if (state.image === managedImage) {
                throw new CloudError("CONTAINER_IMAGE_NOT_FOUND. Cloudflare could not find the built-in Node.js image. Check Containers availability in your account.");
              }
              throw new CloudError("CONTAINER_IMAGE_NOT_FOUND. Verify the image digest and keep a registry tag pointing to it.");
            case "CONTAINER_START_FAILED":
              if (state.image === managedImage) {
                throw new CloudError("Cloudflare could not start the test container. Check Containers in your Cloudflare dashboard and wait a minute before retrying. Your tasks have not been activated.");
              }
              throw new CloudError("CONTAINER_START_FAILED. Check the image, Supervisor bootstrap and container logs.");
            case "ACK_TIMEOUT":
              throw new CloudError("ACK_TIMEOUT. Check the run, container logs and callback URL before retrying.");
            default:
              throw new CloudError("Smoke task failed. Inspect its run and container logs.");
          }
        }
        check(result.output === 42, "Unexpected smoke task output. Inspect the run.");
        log("Managed smoke task returned 42. No change to the default release.");
        return { runId, output: result.output };
      } catch (error) {
        if (error instanceof CloudError) throw error;
        throw new CloudError("Could not " + step + ". Open the Dashboard to check for a running test before retrying.");
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    },
  };
}

export function installationNamesFor(name, nonce) {
  const base = `ft-${name}-${nonce}`;
  return {
    worker: base, db: base + "-db", queue: base + "-events", bucket: base + "-files",
    app: base + "-vm", repo: base + "-managedinstancedo-node22_slim",
    tenant: base + "-tenant", project: base + "-project", key: base + "-key",
  };
}

/**
 * Discovers live FlareTask installations in a Cloudflare account directly from
 * Cloudflare Resource APIs + D1 Catalog, enabling zero-secret-loss recovery on a
 * new machine (`flaretask link`) and multi-project / multi-environment sharing.
 */
export async function discoverAccountDeployments(account, env, { fetchImpl = globalThis.fetch } = {}) {
  check(/^[a-f0-9]{32}$/.test(account ?? ""), "Invalid Cloudflare account ID.");
  check(typeof env?.CLOUDFLARE_API_TOKEN === "string" && env.CLOUDFLARE_API_TOKEN.length > 0,
    "Cloudflare authentication token required to discover deployments.");
  const accountUrl = `https://api.cloudflare.com/client/v4/accounts/${account}`;
  const headers = { authorization: "Bearer " + env.CLOUDFLARE_API_TOKEN, "content-type": "application/json" };

  async function cfGet(path) {
    const res = await fetchImpl(accountUrl + path, {
      method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(45_000),
    }).catch(() => null);
    if (!res || !res.ok) return null;
    const body = await res.json().catch(() => null);
    return body?.success === true ? body.result : null;
  }

  const subRes = await cfGet("/workers/subdomain");
  const subdomain = subRes?.subdomain;
  if (!/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.test(subdomain ?? "")) return [];

  const dbs = await cfGet("/d1/database");
  if (!Array.isArray(dbs)) return [];

  const discovered = [];
  const pattern = /^ft-([a-z][a-z0-9-]{1,20}[a-z0-9])-([a-f0-9]{12})-db$/;

  for (const dbRow of dbs) {
    const match = typeof dbRow?.name === "string" ? pattern.exec(dbRow.name) : null;
    if (!match || typeof dbRow?.uuid !== "string") continue;
    const [, installName, nonce] = match;
    const names = installationNamesFor(installName, nonce);
    const candidateState = {
      schema: 1,
      name: installName,
      nonce,
      account,
      phase: "ready",
      linked: true,
      names,
      ids: { db: dbRow.uuid },
      tags: [],
      previousKeys: {},
      cap: 4,
      image: managedImage,
      subdomain,
    };

    try {
      const provider = cloudProvider(candidateState, env, { fetchImpl });
      const [workerRow, bucketRow, queueRow, appRow] = await Promise.all([
        provider.lookup("worker"),
        provider.lookup("bucket"),
        provider.lookup("queue"),
        provider.lookup("app"),
      ]);
      if (!workerRow?.id || !bucketRow?.creation_date || !queueRow?.queue_id || !appRow?.id) continue;
      candidateState.ids = {
        db: dbRow.uuid,
        bucket: bucketRow.creation_date,
        queue: queueRow.queue_id,
        worker: workerRow.id,
        app: appRow.id,
      };
      const supervisor = await provider.supervisorHash();
      if (!supervisor) continue;
      candidateState.supervisor = supervisor;

      const settings = await cfGet(`/workers/scripts/${names.worker}/settings`);
      if (Array.isArray(settings?.bindings)) {
        const capBinding = settings.bindings.find(b => b?.name === "MANAGED_MAX_INSTANCES" && typeof b?.text === "string");
        const parsedCap = capBinding ? Number(capBinding.text) : NaN;
        if (Number.isSafeInteger(parsedCap) && parsedCap > 0) candidateState.cap = parsedCap;
      }

      const catalog = await provider.listCatalogProjects();
      discovered.push({
        state: candidateState,
        apiUrl: workerConfig(candidateState).vars.CONTROL_PLANE_CALLBACK_URL,
        projects: Array.isArray(catalog.projects) ? catalog.projects : [],
        environments: Array.isArray(catalog.environments) ? catalog.environments : [],
      });
    } catch {
      // Skip incomplete or inaccessible installations cleanly.
    }
  }

  return discovered;
}
