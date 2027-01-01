import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
const control = join(root, "apps", "control-plane");
const runtime = join(root, "apps", "runtime-supervisor");
const cli = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const object = "platform/supervisor/runtime-supervisor.mjs";
export const sha = bytes => createHash("sha256").update(bytes).digest("hex");

// Never include request payloads, Cloudflare responses, subprocess logs or config contents in errors.
export class CloudError extends Error {}
export function check(ok, message) {
  if (!ok) throw new CloudError(message);
}

export async function buildSupervisor(state) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  check(major > 22 || major === 22 && minor >= 19, "Use Node.js 22.19 or newer.");
  check(existsSync(cli) && ["protocol/dist/index.js", "sdk/dist/index.js", "cli/dist/deployer.js"]
    .every(file => existsSync(join(root, "packages", file))),
    "Install the workspace with npm ci and run npm run build first.");
  check(existsSync(join(runtime, "Dockerfile.managed-node22")) &&
    readdirSync(join(control, "migrations")).some(name => name.endsWith(".sql")), "Missing managed Dockerfile or D1 migrations.");
  try {
    const { build } = await import("esbuild");
    const worker = await build({
      entryPoints: [join(control, "src/index.ts")], bundle: true, write: false, metafile: true,
      format: "esm", platform: "browser", target: "es2022", external: ["cloudflare:*", "node:*"], logLevel: "silent",
    });
    const exports = Object.values(worker.metafile.outputs).flatMap(output => output.exports);
    const template = readTemplate();
    const classes = template.migrations.flatMap(migration => migration.new_sqlite_classes ?? []);
    check(exports.includes("default") && template.durable_objects.bindings.every(binding =>
      exports.includes(binding.class_name) && classes.includes(binding.class_name)),
    "Check Worker exports and Durable Object migrations in the control-plane template.");
    if (state) {
      // Validate the generated Wrangler deployment with inert identifiers. A
      // synthetic digest avoids starting Docker or resolving a live registry.
      const account = "0".repeat(32);
      const config = workerConfig({
        names: state.names, cap: state.cap, account, subdomain: "preview",
        ids: { db: "00000000-0000-0000-0000-000000000000" },
        image: "registry.cloudflare.com/" + account + "/offline@sha256:" + "0".repeat(64),
      });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^CLOUDFLARE_/i.test(key)));
      wrangler(["deploy", "--dry-run"], { env, config });
    }
    const result = await build({
      entryPoints: [join(runtime, "src/index.ts")], bundle: true, write: false,
      format: "esm", platform: "node", target: "node22", logLevel: "silent",
      banner: { js: 'import { createRequire as _require } from "node:module"; const require = _require(import.meta.url);' },
    });
    return result.outputFiles[0].contents;
  } catch (error) {
    if (error instanceof CloudError) throw error;
    throw new CloudError("Could not bundle Worker or Supervisor. Rebuild the workspace and check the installed dependencies.");
  }
}

function readTemplate() {
  return JSON.parse(readFileSync(join(control, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""));
}

export function workerConfig(state) {
  const { account, names, ids, subdomain, cap, image } = state;
  // Copy only the required runtime declarations. No test configuration or account routes are imported.
  const source = readTemplate();
  return {
    name: names.worker, account_id: account, main: join(control, "src/index.ts"),
    compatibility_date: source.compatibility_date, compatibility_flags: source.compatibility_flags,
    workers_dev: true, preview_urls: false, send_metrics: false,
    vars: {
      ENVIRONMENT: "production", CONTROL_PLANE_CALLBACK_URL: `https://${names.worker}.${subdomain}.workers.dev`,
      MANAGED_CONTAINER_ROUTE: "durable_object", MANAGED_MAX_INSTANCES: String(cap),
      DEFAULT_SLEEP_AFTER_SEC: "60", MAX_ALARM_BATCH_SIZE: "150", HOT_RETENTION_DAYS: "7",
    },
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
      images: { node22_slim: image ? { image } : { dockerfile: "./image/Dockerfile" } },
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
    check(result.status === 0, `Wrangler ${args[0]} failed. Check token permissions, Docker, bindings and Cloudflare limits. Run doctor --remote before retrying.`);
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
  async function http(url, options, label, missing = false) {
    const res = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(45_000) })
      .catch(() => { throw new CloudError(label + " failed or timed out. Verify connectivity and remote state."); });
    if (missing && res.status === 404) return null;
    check(res.ok, `${label} failed (HTTP ${res.status}). Check the account, resource and token permissions.`);
    return res;
  }
  async function request(path, method = "GET", data, missing = false, binary = false) {
    const label = `Cloudflare ${method} ${path.split("?")[0]}`;
    const res = await http(accountUrl + path, {
      method, headers: { authorization: "Bearer " + env.CLOUDFLARE_API_TOKEN,
        "content-type": binary ? "application/javascript" : "application/json" },
      body: binary ? data : JSON.stringify(data),
    }, label, missing);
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
  async function query(sql, params = []) {
    const result = await request(paths.db() + "/query", "POST", { sql, params });
    check(result?.[0]?.success === true, "D1 initialization or schema check failed.");
    return result[0].results;
  }
  async function registerKey(id, keyHash) {
    await query("INSERT OR IGNORE INTO api_keys(key_id,tenant_id,project_id,environment,key_hash,scopes_json,status,created_at_ms) VALUES (?,?,?,?,?,?,'active',?)",
      [id, names.tenant, names.project, "production", keyHash,
        JSON.stringify(["releases:read", "releases:write", "runs:read", "runs:write"]), Date.now()]);
    const rows = await query(`SELECT k.key_id FROM api_keys k
      JOIN projects p ON k.project_id=p.project_id AND k.tenant_id=p.tenant_id
      JOIN environments e ON k.project_id=e.project_id AND e.environment=k.environment
      WHERE k.key_id=? AND k.key_hash=? AND k.tenant_id=? AND k.project_id=?
        AND k.environment='production' AND k.status='active'`, [id, keyHash, names.tenant, names.project]);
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
      const { subdomain } = await request("/workers/subdomain");
      check(/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.test(subdomain ?? ""),
        "Enable a workers.dev subdomain in this account first.");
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
    async seed(keyHash) {
      const now = Date.now();
      await query("INSERT OR IGNORE INTO projects(project_id,tenant_id,name,created_at_ms) VALUES (?,?,?,?)",
        [names.project, names.tenant, names.project, now]);
      await query("INSERT OR IGNORE INTO environments(project_id,environment,created_at_ms,updated_at_ms) VALUES (?,?,?,?)",
        [names.project, "production", now, now]);
      await registerKey(names.key, keyHash);
    },
    async health(key) {
      const url = config().vars.CONTROL_PLANE_CALLBACK_URL;
      const status = await (await http(url + "/healthz", {}, "Worker health check")).json();
      check(status.ok === true && status.env === "production", "Worker is not in production mode.");
      const auth = { headers: { authorization: "Bearer " + key } };
      for (const [path, field] of [["/v1/releases", "releases"], ["/v1/runs?limit=1", "runs"]]) {
        const body = await (await http(url + path, auth, "Authenticated " + field + " check")).json();
        check(Array.isArray(body[field]), "Unexpected " + field + " response.");
      }
    },
    async smoke(apiKey, dir, log) {
      const projectRoot = mkdtempSync(join(dir, "probe-"));
      try {
        const { deployProjectRelease } = await import("../packages/cli/dist/deployer.js");
        const { createTasksClient } = await import("@flaretask/sdk");
        mkdirSync(join(projectRoot, "workers"));
        writeFileSync(join(projectRoot, "package.json"), '{"private":true,"type":"module"}');
        writeFileSync(join(projectRoot, "workers/smoke.ts"), `
          import { task } from "@flaretask/sdk";
          export const smoke = task({
            id: "flaretask.smoke", pool: "cloudflare", retry: { maxAttempts: 1 },
            async run(input: { value: number }) { return input.value * 2; }
          });`);
        const apiUrl = config().vars.CONTROL_PLANE_CALLBACK_URL;
        const client = { apiUrl, apiKey, fetchImpl: (url, init) => {
          check(new URL(url).origin === apiUrl, "Unexpected smoke check destination.");
          return fetchImpl(url, { ...init, redirect: "error",
            signal: AbortSignal.any([AbortSignal.timeout(40_000), ...(init?.signal ? [init.signal] : [])]) });
        } };
        const { releaseId } = await deployProjectRelease({
          ...client, projectRoot, outDir: join(projectRoot, "dist"), projectId: names.project,
          environment: "production", setAsDefault: false,
        });
        const sdk = createTasksClient({ ...client, preferredReleaseId: releaseId, defaultReleaseMode: "strict" });
        const { runId } = await sdk.trigger("flaretask.smoke", { value: 21 });
        log("Waiting for managed smoke run " + runId);
        const result = await sdk.waitForRun(runId, { maxWaitMs: 120_000 });
        // Print only known codes. Runtime error text may contain private URLs or secrets.
        if (!result.ok) {
          switch (result.error?.code) {
            case "CONTAINER_IMAGE_NOT_FOUND":
              throw new CloudError("CONTAINER_IMAGE_NOT_FOUND. Verify the image digest and keep a registry tag pointing to it.");
            case "CONTAINER_START_FAILED":
              throw new CloudError("CONTAINER_START_FAILED. Check the image, Supervisor bootstrap and container logs.");
            case "ACK_TIMEOUT":
              throw new CloudError("ACK_TIMEOUT. Check the run, container logs and callback URL before retrying.");
            default:
              throw new CloudError("Smoke task failed. Inspect its run and container logs.");
          }
        }
        check(result.output === 42, "Unexpected smoke task output. Inspect the run.");
        log("Managed smoke task returned 42. No change to the default release.");
      } finally {
        rmSync(projectRoot, { recursive: true, force: true });
      }
    },
  };
}
