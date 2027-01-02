import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { runCloud } from "../scripts/cloud.mjs";
import { cloudProvider, sha } from "../scripts/cloud-provider.mjs";

const account = "a".repeat(32);
const apply = ["--apply", "--confirm", "demo"];
const destroy = ["--apply", "--confirm", "delete:demo"];
const pinned = "registry.cloudflare.com/" + account + "/base@sha256:" + "b".repeat(64);
const runId = "run_s0_0000000000000000000";
const supervisorKey = "platform/supervisor/runtime-supervisor.mjs";

// Exercise both the lifecycle and the HTTP adapter. Requests never leave this fake account.
// Simulate Wrangler applying the real migration SQL to a fresh in-memory D1 catalog.
function sandbox() {
  const base = mkdtempSync(join(process.cwd(), "tests", "cloud-cli-"));
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => { db.close(); rmSync(base, { recursive: true, force: true }); });
  const dir = join(base, ".local-data/cloud/demo");
  const read = (name = "manifest.json") => readFileSync(join(dir, name), "utf8");
  const state = () => JSON.parse(read());
  const env = { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: "unit-test-only" };
  const log: string[] = [];
  const resources: Record<string, any> = {};
  const tags = new Set<string>();
  const objects = new Set<string>();
  const listing = vi.fn((keys: string[]) => Response.json({
    success: true, result: keys.map(key => ({ key, etag: "abc", size: 123 })),
  }));
  const faults = { migrate: false, afterPublish: false, bucketNotEmpty: false, health: false, key: false,
    newWorkerDuringMigration: false, cascadeAppDeletion: false, smokeError: "",
    keepWorker: false, replaceBucket: false, failedBundle: "", addAfterDelete: "" };
  const changes: string[] = [];
  let migrated = false;
  let supervisor: Uint8Array | null = null;
  let bundle = new Uint8Array([1, 2, 3]);
  let releaseId = "";
  const fetchImpl = vi.fn(async (input: string, init: any = {}) => {
    const url = new URL(input);
    const { names } = state();
    const path = url.pathname;
    const method = init.method ?? "GET";
    expect(init.redirect).toBe("error");
    const cf = (result: unknown) => Response.json({ success: true, result });
    const missing = () => new Response(null, { status: 404 });
    if (url.hostname !== "api.cloudflare.com") {
      expect(url.origin).toBe("https://" + names.worker + ".sandbox.workers.dev");
      if (path === "/healthz") return Response.json({ ok: true, env: "production" });
      const hash = sha(init.headers.authorization.slice(7));
      const found = db.prepare("SELECT key_id FROM api_keys WHERE key_hash=? AND status='active'").get(hash);
      if (faults.health || !found) return new Response("sensitive detail", { status: 403 });
      if (path === "/v1/releases" && method === "GET") return Response.json({ releases: [] });
      if (path === "/v1/runs" && method === "GET") return Response.json({ runs: [] });
      if (path.startsWith("/v1/releases/artifacts/")) return Response.json({ r2Key: "test-bundle" });
      if (path === "/v1/releases" && method === "POST") {
        const body = JSON.parse(init.body);
        expect(body.setAsDefault).toBe(false);
        expect(body.manifest.tasks.map((t: any) => t.id)).toEqual(["flaretask.smoke"]);
        expect(body.manifest.schedules).toEqual([]);
        releaseId = body.manifest.releaseId;
        return Response.json({ releaseId });
      }
      if (path === "/v1/runs" && method === "POST") {
        expect(JSON.parse(init.body)).toMatchObject({
          releaseMode: "strict", preferredReleaseId: releaseId, input: { value: 21 },
        });
        return Response.json({ runId, releaseId, status: "queued", deduplicated: false });
      }
      if (path === "/v1/runs/" + runId + "/wait") return Response.json({
        runId, releaseId, projectId: names.project, taskId: "flaretask.smoke", environment: "production",
        status: faults.smokeError ? "failed" : "succeeded",
        output: faults.smokeError ? null : { kind: "inline", json: 42, sizeBytes: 2 },
        error: faults.smokeError ? { code: faults.smokeError, message: "sensitive detail", retryable: false } : null,
        createdAtMs: 0,
        updatedAtMs: 1, attemptCount: 1, maxAttempts: 1, pool: "cloudflare", concurrencyKey: null, scheduledForMs: null,
      });
      throw Error("Unexpected task API call");
    }
    expect(init.headers.authorization).toBe("Bearer " + env.CLOUDFLARE_API_TOKEN);
    const prefix = "/client/v4/accounts/" + account;
    expect(path.startsWith(prefix + "/")).toBe(true);
    const p = path.slice(prefix.length);
    if (p === "/workers/subdomain") return cf({ subdomain: "sandbox" });
    if (p === "/containers/me") return cf({});
    if (method !== "GET") changes.push(method + " " + p);
    if (p === "/d1/database/db-id/query") {
      const { sql, params } = JSON.parse(init.body);
      const rows = db.prepare(sql).all(...params);
      if (faults.key && sql.startsWith("INSERT OR IGNORE INTO api_keys")) return new Response(null, { status: 500 });
      return cf([{ success: true, results: rows }]);
    }
    const objectPath = "/r2/buckets/" + names.bucket + "/objects";
    if (p === objectPath && method === "GET") {
      expect(url.search).toMatch(/^\?limit=1000(?:&cursor=[^&]+)?$/);
      return listing(supervisor ? [supervisorKey, ...objects] : [...objects], url.searchParams.get("cursor"));
    }
    if (p === objectPath + "/" + supervisorKey) {
      if (method === "PUT") supervisor = init.body;
      if (method === "DELETE") supervisor = null;
      return method === "GET" && !supervisor ? missing() : new Response(supervisor);
    }
    if (p.startsWith(objectPath + "/") && method === "DELETE") {
      const key = p.slice(objectPath.length + 1);
      if (faults.failedBundle === key) return new Response(null, { status: 503 });
      expect(objects.delete(key)).toBe(true);
      if (faults.addAfterDelete) objects.add(faults.addAfterDelete);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE" && p === "/queues/queue-id/consumers/consumer-id") {
      expect(resources.queue.consumers[0].script).toBe(names.worker);
      resources.queue.consumers = [];
      resources.queue.consumers_total_count = 0;
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && p === "/queues") return cf(resources.queue ? [resources.queue] : []);
    if (method === "GET" && p === "/containers/applications") return cf(resources.app ? [resources.app] : []);
    const kind = p.startsWith("/d1/database") ? "db" : p.startsWith("/r2/buckets") ? "bucket" :
      p.startsWith("/workers/workers/") ? "worker" : p.startsWith("/queues/") || p === "/queues" ? "queue" :
        p.startsWith("/containers/applications/") ? "app" : "";
    if (!kind) throw Error("Unexpected management API call");
    if (method === "POST") {
      const body = JSON.parse(init.body);
      expect(resources[kind]).toBeUndefined();
      resources[kind] = kind === "db" ? { uuid: "db-id", name: body.name } : kind === "queue"
        ? { queue_id: "queue-id", queue_name: body.queue_name,
          producers: [], producers_total_count: 0, consumers: [], consumers_total_count: 0 } : { name: body.name, creation_date: "2025-01-01T00:00:00Z" };
    }
    if (method === "DELETE") {
      if (kind === "worker" && resources.queue?.consumers.length) return new Response(null, { status: 403 });
      if (kind === "bucket" && (faults.bucketNotEmpty || objects.size || supervisor)) return new Response(null, { status: 409 });
      expect(p.split("/").pop()).toBe(({ worker: names.worker, app: "app-id", queue: "queue-id", bucket: names.bucket, db: "db-id" } as any)[kind]);
      if (kind !== "worker" || !faults.keepWorker) delete resources[kind];
      if (kind === "worker" && faults.replaceBucket) resources.bucket.creation_date = "2026-04-01T00:00:00Z";
      if (kind === "worker" && faults.cascadeAppDeletion) delete resources.app;
      return cf({});
    }
    return resources[kind] ? cf(resources[kind]) : missing();
  });
  const invoke = vi.fn((args: string[], { config, signingFile }: any) => {
    const { names, image } = state();
    if (args[0] === "containers") {
      expect(image).toBeNull();
      if (args[2] === "list") return JSON.stringify([{ name: names.repo, tags: [...tags] }]);
      expect(args[3]).toMatch(new RegExp("^" + names.repo + ":wrangler-"));
      tags.delete(args[3]!.split(":")[1]!);
      return;
    }
    expect(config.d1_databases[0].database_id).toBe("db-id");
    if (args[0] === "d1") {
      expect(args).toEqual(["d1", "migrations", "apply", "CATALOG_DB", "--remote", "--force"]);
      if (faults.migrate) throw Error("mock migration failure");
      if (faults.newWorkerDuringMigration) resources.worker = { name: names.worker, id: "foreign" };
      if (!migrated) {
        for (const file of readdirSync("apps/control-plane/migrations").filter(name => name.endsWith(".sql")).sort()) {
          db.exec(readFileSync(join("apps/control-plane/migrations", file), "utf8"));
        }
        migrated = true;
      }
      return;
    }
    expect(args).toEqual(["deploy"]);
    expect(config.vars).toMatchObject({ ENVIRONMENT: "production", MANAGED_CONTAINER_ROUTE: "durable_object",
      MANAGED_MAX_INSTANCES: String(state().cap), CONTROL_PLANE_CALLBACK_URL: "https://" + names.worker + ".sandbox.workers.dev" });
    expect(config.vars).not.toHaveProperty("LOCAL_RUNNER_AUTH_BYPASS");
    expect(config.durable_objects.bindings).toHaveLength(5);
    expect(config.migrations).toHaveLength(2);
    expect(config.containers[0].scheduling_policy).toBe("durable_object");
    expect(config.containers[0].images.node22_slim).toEqual(image ? { image } : { dockerfile: "./image/Dockerfile" });
    if (state().phase === "setup") expect(Object.keys(JSON.parse(readFileSync(signingFile, "utf8")))).toEqual(["JWT_SIGNING_SECRET"]);
    else expect(signingFile).toBeUndefined();
    if (!image) tags.add("wrangler-v" + tags.size);
    resources.worker = { name: names.worker, id: "worker-id" };
    Object.assign(resources.queue, {
      producers: [{ type: "worker", script: names.worker }], producers_total_count: 1,
      consumers: [{ type: "worker", script: names.worker, consumer_id: "consumer-id" }], consumers_total_count: 1,
    });
    if (faults.afterPublish) throw Error("partial publish");
    resources.app = { name: names.app, id: "app-id", durable_objects: { namespace_id: "app-id" }, scheduling_policy: "durable_object" };
  });
  const providerFactory = vi.fn((record, environment) => cloudProvider(record, environment, { fetchImpl, invoke }));
  const options = { base, env, log: (line: string) => log.push(line), providerFactory, build: async () => bundle };
  const run = (command: string, ...args: string[]) => runCloud([command, "--name", "demo", ...args], options);
  const remove = (...args: string[]) => runCloud(["destroy", "--name", "demo", ...args], { ...options, removeProjectBundles: true });
  return { run, remove, objects, listing, read, state, dir, db, env, log, resources, tags, changes, faults, fetchImpl, invoke,
    nextBuild: () => { bundle = new Uint8Array([4, 5, 6]); } };
}

describe("guided removal of project bundles", () => {
  async function installed() {
    const s = sandbox();
    await s.run("plan", "--save", "--image", pinned);
    await s.run("setup", ...apply);
    const { names } = s.state();
    const prefix = `tenants/${names.tenant}/projects/${names.project}/bundles/`;
    const bundles = ["code", "deps-linux-amd64", "deps-linux-arm64"].map(kind => prefix + kind + "/" + "a".repeat(64) + ".tar.gz");
    for (const key of bundles) s.objects.add(key);
    s.changes.length = 0;
    return { ...s, names, bundles, prefix };
  }

  it("requires confirmation and removes only reviewed files, after the Worker and before the Supervisor", async () => {
    const s = await installed();
    const receipt = s.state();
    await s.remove();
    await expect(s.remove(...apply)).rejects.toThrow(/delete:demo/);
    expect(s.listing).not.toHaveBeenCalled();
    expect(s.changes).toEqual([]);
    await s.remove(...destroy);
    const deleted = s.changes.map(p => p.split("/objects/").at(-1));
    expect(deleted.filter(p => s.bundles.includes(p!))).toEqual(s.bundles);
    expect(deleted.indexOf(s.bundles[0])).toBeGreaterThan(deleted.indexOf("DELETE /workers/workers/" + s.names.worker));
    expect(deleted.indexOf(supervisorKey)).toBeGreaterThan(deleted.indexOf(s.bundles[2]));
    expect(s.listing).toHaveBeenCalledTimes(3);
    expect(s.state()).toMatchObject({ phase: "destroyed", ids: receipt.ids, names: receipt.names });
    expect(s.objects.size).toBe(0);
    expect(s.resources).toEqual({});
  });

  it("keeps ordinary CLI destroy from removing release archives", async () => {
    const s = await installed();
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/409/);
    expect([...s.objects]).toEqual(s.bundles);
    expect(s.listing).not.toHaveBeenCalled();
    await s.remove(...destroy);
    expect(s.state().phase).toBe("destroyed");
  });

  it("cleans up task logs, claim-check inputs, attempt artifacts and paginated R2 listings during guided removal", async () => {
    const s = await installed();
    const projectBase = `tenants/${s.names.tenant}/projects/${s.names.project}/`;
    const runtimeFiles = [
      `${projectBase}logs/run_s0_0mycll8nlvut0pwv97d/att_01/1735776000000-a1b2c3d4.ndjson`,
      `${projectBase}inputs/${"b".repeat(64)}.json`,
      `${projectBase}runs/run_s0_0mycll8nlvut0pwv97d/attempts/att_01/__output.json`,
      `${projectBase}runs/run_s0_0mycll8nlvut0pwv97d/attempts/att_01/report.pdf`,
    ];
    for (const f of runtimeFiles) s.objects.add(f);
    for (let i = 0; i < 1002; i++) {
      s.objects.add(`${projectBase}inputs/${sha("pad-" + i)}.json`);
    }
    // Simulate >1000 objects paginated across 2 R2 pages when listing before & after deletion
    s.listing.mockImplementation((keys: string[], cursor?: string | null) => {
      if (keys.length < 1000) {
        return Response.json({ success: true, result: keys.map(key => ({ key, etag: "abc", size: 10 })) });
      }
      if (!cursor) {
        return Response.json({
          success: true,
          result: keys.slice(0, 1000).map(key => ({ key, etag: "abc", size: 10 })),
          result_info: { is_truncated: true, cursor: "page-2" },
        });
      }
      expect(cursor).toBe("page-2");
      return Response.json({
        success: true,
        result: keys.slice(1000).map(key => ({ key, etag: "p2", size: 5 })),
        result_info: { is_truncated: false },
      });
    });

    await s.remove(...destroy);
    expect(s.objects.size).toBe(0);
    expect(s.state().phase).toBe("destroyed");
  });

  it("leaves a working deployment intact when even one object belongs elsewhere or has a malformed key", async () => {
    const s = await installed();
    const key = s.bundles[0]!;
    for (const other of ["personal.txt", supervisorKey + ".bak", s.prefix + "logs/abc", key.replace(s.names.tenant, "other"),
      key.replace(s.names.project, s.names.project + "-sibling"), key.replace("code/", "../code/"), key + "?x=1",
      key.replace("code", "deps-linux-x86"), key.replace("a".repeat(64), "A".repeat(64)), key.replace("a".repeat(64), "a".repeat(63))]) {
      s.objects.add(other);
      await expect(s.remove(...destroy)).rejects.toThrow(/Unexpected files/);
      expect(s.objects.delete(other)).toBe(true);
    }
    expect(s.state().phase).toBe("ready");
    expect(s.changes).toEqual([]);
  });

  it("fails closed on malformed, truncated, full, or inconsistent inventories", async () => {
    const s = await installed();
    const result = [supervisorKey, ...s.bundles].map(key => ({ key }));
    const full = Array.from({ length: 1000 }, (_, i) => ({ key: s.prefix + "code/" + sha(String(i)) + ".tar.gz" }));
    for (const body of [{ result: null }, { result: [null] }, { result: full }, { result, cursor: "more" },
      { result, truncated: true }, { result, result_info: { cursor: "more" } }, { result: [...result, ...result] },
      { result: result.slice(1) }, { result: [{ key: s.bundles[0], size: -5 }] }]) {
      s.listing.mockImplementationOnce(() => Response.json({ success: true, ...body }));
      await expect(s.remove(...destroy)).rejects.toThrow(/complete list|Unexpected files|Supervisor changed/);
    }
    expect(s.state().phase).toBe("ready");
    expect(s.changes).toEqual([]);
  });

  it.each(["keepWorker", "replaceBucket", "changedObjects"] as const)("revalidates ownership before any object deletes (%s)", async fault => {
    const s = await installed();
    if (fault === "changedObjects") {
      s.listing.mockImplementation(keys => Response.json({ success: true,
        result: keys.map(key => ({ key, etag: s.resources.worker ? "before" : "after" })) }));
    } else s.faults[fault] = true;
    await expect(s.remove(...destroy)).rejects.toThrow(/pending|ownership|files changed/i);
    expect(s.changes.some(c => c.includes("/objects/"))).toBe(false);
    expect([...s.objects]).toEqual(s.bundles);
    expect(s.state().phase).toBe("destroying");
  });

  it("resumes a partial deletion, preserving the Supervisor when a new unknown object appears", async () => {
    const s = await installed();
    s.faults.failedBundle = s.bundles[1]!;
    await expect(s.remove(...destroy)).rejects.toThrow(/503/);
    expect([...s.objects]).toEqual(s.bundles.slice(1));
    expect(s.state().phase).toBe("destroying");
    s.faults.failedBundle = "";
    s.faults.addAfterDelete = "unrelated.txt";
    await expect(s.remove(...destroy)).rejects.toThrow(/Unexpected files/);
    expect([...s.objects]).toEqual(["unrelated.txt"]);
    expect(s.changes.some(c => c.includes(supervisorKey))).toBe(false);
    expect(s.resources.db).toBeDefined();
    s.objects.clear();
    await s.remove(...destroy);
    expect(s.changes.filter(c => c.startsWith("DELETE /workers/workers/"))).toHaveLength(1);
    expect(s.state().phase).toBe("destroyed");
  });
});

describe("isolated cloud lifecycle", () => {
  it("defaults to offline operation and refuses incomplete or inconsistent consent", async () => {
    const s = sandbox();
    for (const verb of ["plan", "doctor", "setup", "upgrade", "rotate-key", "revoke-key", "destroy"]) await s.run(verb);
    expect(existsSync(s.dir)).toBe(false);
    await expect(s.run("setup", "--apply")).rejects.toThrow(/confirm/);
    await expect(s.run("destroy", ...apply)).rejects.toThrow(/delete:demo/);
    await expect(s.run("doctor", "--smoke", "--remote")).rejects.toThrow(/require/);
    await expect(s.run("setup", ...apply)).rejects.toThrow(/Save/);
    await expect(s.run("plan", "--name", "../x")).rejects.toThrow(/Duplicate/);
    await expect(s.run("plan", "--save", "--image", "docker.io/node:22")).rejects.toThrow(/digest/);
    await expect(s.run("plan", "--save", "--cap", "0")).rejects.toThrow(/positive/);
    await s.run("plan", "--save");
    const original = s.read();
    await expect(s.run("plan", "--save")).rejects.toThrow(/already exists/);
    s.env.CLOUDFLARE_ACCOUNT_ID = "b".repeat(32);
    await expect(s.run("setup", ...apply)).rejects.toThrow(/matching/);
    expect(s.read()).toBe(original);
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect(s.invoke).not.toHaveBeenCalled();
  });

  it("builds a scoped deployment, checks health, upgrades without re-seeding and deletes by receipt", async () => {
    const s = sandbox();
    await s.run("plan", "--save");
    await s.run("doctor", "--remote");
    expect(s.changes).toEqual([]);
    await s.run("setup", ...apply);
    const first = s.state();
    const project = s.read("project.env").trim().split("=").at(-1)!;
    const signing = JSON.parse(s.read("worker-secrets.json")).JWT_SIGNING_SECRET;
    expect(first.phase).toBe("ready");
    expect(first.tags).toEqual(["wrangler-v0"]);
    const row = s.db.prepare("SELECT key_hash,scopes_json FROM api_keys").get()!;
    expect(row.key_hash).toBe(sha(project));
    expect(JSON.parse(row.scopes_json as string)).toEqual([
      "releases:read", "releases:write",
      "runs:read", "runs:write", "runs:input:read",
      "secrets:read", "secrets:write",
      "runners:revoke",
    ]);
    await s.run("doctor", "--remote");
    await expect(s.run("setup", ...apply)).rejects.toThrow(/upgrade/);
    s.nextBuild();
    await s.run("upgrade", "--cap", "6", ...apply);
    expect(s.state().cap).toBe(6);
    expect(s.state().ids).toEqual(first.ids);
    expect(s.state().supervisor).not.toBe(first.supervisor);
    expect(s.state().tags).toHaveLength(2);
    expect(s.changes.filter(c => c.includes("/query"))).toHaveLength(4);
    for (const value of [project, signing, s.env.CLOUDFLARE_API_TOKEN]) {
      expect(s.log.join("\n") + s.read()).not.toContain(value);
    }
    await s.run("destroy", ...destroy);
    expect(s.state().phase).toBe("destroyed");
    expect(s.resources).toEqual({});
    expect(s.tags.size).toBe(0);
  });

  it("refuses to adopt a pre-existing resource before making any changes", async () => {
    const s = sandbox();
    await s.run("plan", "--save");
    s.resources.worker = { name: s.state().names.worker, id: "foreign" };
    await expect(s.run("setup", ...apply)).rejects.toThrow(/ownership/);
    expect(s.changes).toEqual([]);
    expect(s.resources.worker.id).toBe("foreign");
  });

  it("refuses to publish over or clean up a Worker that appeared during migration", async () => {
    const s = sandbox();
    await s.run("plan", "--save");
    s.faults.newWorkerDuringMigration = true;
    await expect(s.run("setup", ...apply)).rejects.toThrow(/ownership/);
    expect(s.invoke.mock.calls.some(([args]) => args[0] === "deploy")).toBe(false);
    expect(s.state().ids.worker).toBeUndefined();
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/ownership/);
    expect(s.changes.some(c => c.startsWith("DELETE"))).toBe(false);
    expect(s.resources.worker.id).toBe("foreign");
  });

  it("detaches only the owned queue consumer before removing the Worker and resumes after detachment", async () => {
    const s = sandbox();
    await s.run("plan", "--save", "--image", pinned);
    await s.run("setup", ...apply);
    const q = s.resources.queue;
    const worker = s.state().names.worker;
    q.consumers[0].script = "foreign";
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/Unexpected Queue/);
    q.consumers[0].script = worker;
    q.producers[0].script = "foreign";
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/Unexpected Queue/);
    q.producers[0].script = worker;
    q.consumers_total_count = 2;
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/Unexpected Queue/);
    q.consumers_total_count = 1;
    expect(s.changes.filter(c => c.startsWith("DELETE"))).toEqual([]);
    s.faults.bucketNotEmpty = true;
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/409/);
    s.faults.bucketNotEmpty = false;
    await s.run("destroy", ...destroy);
    const deletions = s.changes.filter(c => c.startsWith("DELETE"));
    expect(deletions.slice(0, 2)).toEqual(["DELETE /queues/queue-id/consumers/consumer-id", "DELETE /workers/workers/" + worker]);
    expect(deletions.filter(p => p.includes("/consumers/"))).toHaveLength(1);
  });

  it("tolerates the linked application disappearing when its Worker is deleted", async () => {
    const s = sandbox();
    await s.run("plan", "--save");
    await s.run("setup", ...apply);
    s.faults.cascadeAppDeletion = true;
    await s.run("destroy", ...destroy);
    expect(s.changes.some(c => c.startsWith("DELETE /containers/applications/"))).toBe(false);
    expect(s.state().phase).toBe("destroyed");
    expect(s.resources).toEqual({});
  });

  it("resumes after a migration failure without provisioning twice or changing credentials", async () => {
    const s = sandbox();
    await s.run("plan", "--save");
    s.faults.migrate = true;
    await expect(s.run("setup", ...apply)).rejects.toThrow(/migration/);
    expect(Object.keys(s.state().ids)).toEqual(["db", "bucket", "queue"]);
    const first = s.read("project.env");
    s.faults.migrate = false;
    await s.run("setup", ...apply);
    expect(s.read("project.env")).toBe(first);
    expect(s.changes.filter(c => c === "POST /d1/database")).toHaveLength(1);
  });

  it("records a failed partial deploy and retries cleanly when R2 still contains data", async () => {
    const s = sandbox();
    await s.run("plan", "--save");
    s.faults.afterPublish = true;
    await expect(s.run("setup", ...apply)).rejects.toThrow(/partial publish/);
    expect(s.state().ids.worker).toBe("worker-id");
    expect(s.state().tags).toEqual(["wrangler-v0"]);
    s.faults.bucketNotEmpty = true;
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/409/);
    expect(s.state().phase).toBe("destroying");
    expect(s.resources.db).toBeDefined();
    s.faults.bucketNotEmpty = false;
    await s.run("destroy", ...destroy);
    expect(s.resources).toEqual({});
    expect(s.tags.size).toBe(0);
  });

  it("rejects replaced resources, extra tags and tampered names before deletion", async () => {
    const s = sandbox();
    await s.run("plan", "--save");
    await s.run("setup", ...apply);
    const before = [...s.changes];
    s.resources.bucket.creation_date = "2025-02-01T00:00:00Z";
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/ownership/);
    s.resources.bucket.creation_date = s.state().ids.bucket;
    s.tags.add("wrangler-untracked");
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/Untracked/);
    const record = s.state();
    record.names.db = "other-database";
    writeFileSync(join(s.dir, "manifest.json"), JSON.stringify(record));
    await expect(s.run("destroy", ...destroy)).rejects.toThrow(/Invalid deployment/);
    expect(s.changes).toEqual(before);
  });

  it("rotates with an overlap, resumes a lost response, and revokes only the verified prior key", async () => {
    const s = sandbox();
    await s.run("plan", "--save", "--image", pinned);
    await s.run("setup", ...apply);
    const old = s.state().currentKey;
    const original = s.read("project.env");
    s.faults.key = true;
    await expect(s.run("rotate-key", ...apply)).rejects.toThrow(/500/);
    const pending = s.state().pendingKey;
    s.faults.key = false;
    await s.run("rotate-key", ...apply);
    expect(s.state().currentKey).toBe(pending);
    expect(s.read("project.env")).toBe(original);
    expect(s.db.prepare("SELECT count(*) AS n FROM api_keys WHERE status='active'").get()!.n).toBe(2);
    const revoke = (id: string) => s.run("revoke-key", "--apply", "--confirm", "revoke:" + id);
    await expect(revoke(pending)).rejects.toThrow(/previous key/);
    await expect(revoke("unknown")).rejects.toThrow(/previous key/);
    await revoke(old);
    expect(s.db.prepare("SELECT key_id FROM api_keys WHERE status='active'").all()).toEqual([{ key_id: pending }]);
    await s.run("destroy", ...destroy);
    expect(s.invoke.mock.calls.every(([args]) => args[0] !== "containers")).toBe(true);
  });

  it("stops on failed authenticated checks and runs a non-default smoke release only with consent", async () => {
    const s = sandbox();
    await s.run("plan", "--save", "--image", pinned);
    s.faults.health = true;
    await expect(s.run("setup", ...apply)).rejects.toThrow(/403/);
    expect(s.state().phase).toBe("setup");
    expect(s.log.join(" ")).not.toContain("sensitive detail");
    s.faults.health = false;
    await s.run("setup", ...apply);
    await s.run("doctor", "--remote", "--smoke", ...apply);
    expect(s.log.join(" ")).toContain("returned 42");
    s.faults.smokeError = "CONTAINER_IMAGE_NOT_FOUND";
    await expect(s.run("doctor", "--remote", "--smoke", ...apply)).rejects.toThrow(/IMAGE_NOT_FOUND.*registry tag/);
    s.faults.smokeError = "UNTRUSTED_DETAIL";
    await expect(s.run("doctor", "--remote", "--smoke", ...apply)).rejects.toThrow(/^Smoke task failed\. Inspect its run and container logs\.$/);
    expect(s.log.join(" ")).not.toMatch(/sensitive detail|UNTRUSTED_DETAIL/);
  });
});
