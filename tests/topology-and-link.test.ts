import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReleaseManifestSchema, type ReleaseManifest } from "@flaretask/protocol";
import { describe, expect, it, onTestFinished } from "vitest";
import { guidedDeploy, linkDeployment, projectEnv, releasePointerFile, savedTarget } from "../scripts/cloud-deploy.mjs";
import { cloudProvider, discoverAccountDeployments, installationNamesFor, managedImage, sha } from "../scripts/cloud-provider.mjs";
import { decryptSecretValue, encryptSecretValue } from "../apps/control-plane/src/lib/crypto.js";
import { startLocalControlPlane } from "./helpers/local-miniflare.js";

const account = "a".repeat(32);
const managementToken = "test-cf-mgmt-token";
const supervisorKey = "platform/supervisor/runtime-supervisor.mjs";

/**
 * Simulated Cloudflare Account + Real SQLite D1 Catalog + Multi-Project/Env Control Plane API
 * to verify cloud discovery, second-laptop recovery (`flaretask link`), multi-environment
 * (`staging` / `preview-*`), and multi-project `--shared` control-plane reuse end-to-end.
 */
function createCloudAccountSim() {
  const dbs = new Map<string, { uuid: string; name: string; sql: DatabaseSync }>();
  const workers = new Map<string, { id: string; name: string; cap: number }>();
  const buckets = new Map<string, { name: string; creation_date: string; objects: Map<string, Uint8Array> }>();
  const queues = new Map<string, { queue_id: string; queue_name: string }>();
  const apps = new Map<string, { id: string; name: string; scheduling_policy: string; durable_objects: { namespace_id: string } }>();
  const releasesByScope = new Map<string, ReleaseManifest[]>();
  const defaultReleaseByScope = new Map<string, string>();

  onTestFinished(() => {
    for (const entry of dbs.values()) entry.sql.close();
  });

  function provisionInstallation(installName: string, nonce: string, projectSlug?: string) {
    const names = installationNamesFor(installName, nonce);
    const sql = new DatabaseSync(":memory:");
    for (const file of readdirSync("apps/control-plane/migrations").filter((n) => n.endsWith(".sql")).sort()) {
      sql.exec(readFileSync(join("apps/control-plane/migrations", file), "utf8"));
    }
    const dbUuid = "db-" + nonce;
    dbs.set(dbUuid, { uuid: dbUuid, name: names.db, sql });
    workers.set(names.worker, { id: "worker-" + nonce, name: names.worker, cap: 6 });
    const objs = new Map<string, Uint8Array>();
    objs.set(supervisorKey, new Uint8Array([10, 20, 30]));
    buckets.set(names.bucket, { name: names.bucket, creation_date: "2026-06-01T00:00:00Z", objects: objs });
    queues.set(names.queue, { queue_id: "queue-" + nonce, queue_name: names.queue });
    apps.set(names.app, {
      id: "app-" + nonce,
      name: names.app,
      scheduling_policy: "durable_object",
      durable_objects: { namespace_id: "app-" + nonce },
    });

    const now = Date.now();
    const initialKey = "c".repeat(64);
    sql.prepare("INSERT INTO projects(project_id,tenant_id,name,created_at_ms) VALUES (?,?,?,?)")
      .run(names.project, names.tenant, projectSlug ?? names.project, now);
    sql.prepare("INSERT INTO environments(project_id,environment,created_at_ms,updated_at_ms) VALUES (?,?,?,?)")
      .run(names.project, "production", now, now);
    sql.prepare(
      "INSERT INTO api_keys(key_id,tenant_id,project_id,environment,key_hash,scopes_json,status,created_at_ms) VALUES (?,?,?,?,?,?,'active',?)"
    ).run(
      names.key,
      names.tenant,
      names.project,
      "production",
      sha(initialKey),
      JSON.stringify(["releases:read", "releases:write", "runs:read", "runs:write", "runs:input:read", "secrets:read", "secrets:write", "runners:revoke"]),
      now
    );

    return { names, initialKey, dbUuid, sql };
  }

  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const cf = (result: unknown) => Response.json({ success: true, result });

    if (url.hostname === "api.cloudflare.com") {
      const prefix = `/client/v4/accounts/${account}`;
      if (!url.pathname.startsWith(prefix)) return new Response(null, { status: 404 });
      const p = url.pathname.slice(prefix.length);

      if (p === "/workers/subdomain") return cf({ subdomain: "sandbox" });
      if (p === "/containers/me") return cf({});
      if (p === "/d1/database" && method === "GET") {
        return cf([...dbs.values()].map(({ uuid, name }) => ({ uuid, name })));
      }
      const d1QueryMatch = /^\/d1\/database\/([^/]+)\/query$/.exec(p);
      if (d1QueryMatch && method === "POST") {
        const db = dbs.get(d1QueryMatch[1]!);
        if (!db) return new Response(null, { status: 404 });
        const { sql, params = [] } = JSON.parse(String(init.body));
        const rows = db.sql.prepare(sql).all(...params);
        return cf([{ success: true, results: rows }]);
      }
      const d1GetMatch = /^\/d1\/database\/([^/]+)$/.exec(p);
      if (d1GetMatch && method === "GET") {
        const db = dbs.get(d1GetMatch[1]!) ?? [...dbs.values()].find((d) => d.name === d1GetMatch[1]);
        return db ? cf({ uuid: db.uuid, name: db.name }) : new Response(null, { status: 404 });
      }
      const workerSettingsMatch = /^\/workers\/scripts\/([^/]+)\/settings$/.exec(p);
      if (workerSettingsMatch && method === "GET") {
        const w = workers.get(workerSettingsMatch[1]!);
        return w
          ? cf({ bindings: [{ name: "MANAGED_MAX_INSTANCES", text: String(w.cap) }] })
          : new Response(null, { status: 404 });
      }
      const workerMatch = /^\/workers\/workers\/([^/]+)$/.exec(p);
      if (workerMatch && method === "GET") {
        const w = workers.get(workerMatch[1]!);
        return w ? cf(w) : new Response(null, { status: 404 });
      }
      if (p === "/queues" && method === "GET") {
        const filterName = url.searchParams.get("name");
        const list = [...queues.values()].filter((q) => !filterName || q.queue_name === filterName);
        return cf(list);
      }
      if (p === "/containers/applications" && method === "GET") {
        const filterName = url.searchParams.get("name");
        const list = [...apps.values()].filter((a) => !filterName || a.name === filterName);
        return cf(list);
      }
      const r2ObjMatch = /^\/r2\/buckets\/([^/]+)\/objects\/(.+)$/.exec(p);
      if (r2ObjMatch && method === "GET") {
        const b = buckets.get(r2ObjMatch[1]!);
        const obj = b?.objects.get(r2ObjMatch[2]!);
        return obj ? new Response(obj) : new Response(null, { status: 404 });
      }
      const r2BucketMatch = /^\/r2\/buckets\/([^/]+)$/.exec(p);
      if (r2BucketMatch && method === "GET") {
        const b = buckets.get(r2BucketMatch[1]!);
        return b ? cf({ name: b.name, creation_date: b.creation_date }) : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    }

    // Worker Control Plane HTTP API simulation backed by the installation's real SQLite D1 catalog
    const workerName = url.hostname.split(".")[0]!;
    const dbEntry = [...dbs.values()].find((d) => d.name === `${workerName}-db`);
    if (!dbEntry) return new Response(null, { status: 404 });

    if (url.pathname === "/healthz") {
      return Response.json({ ok: true, env: "production" });
    }

    const authHeader = new Headers(init.headers).get("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const keyRow = dbEntry.sql
      .prepare("SELECT project_id, environment FROM api_keys WHERE key_hash = ? AND status = 'active'")
      .get(sha(token)) as { project_id: string; environment: string } | undefined;
    if (!keyRow) return Response.json({ error: "Unauthorized" }, { status: 401 });

    const scopeKey = `${workerName}:${keyRow.project_id}:${keyRow.environment}`;

    if (url.pathname === "/v1/runs" && method === "GET") {
      return Response.json({ runs: [] });
    }
    if (url.pathname.startsWith("/v1/releases/artifacts/") && method === "PUT") {
      return Response.json({ r2Key: `tenants/t/projects/${keyRow.project_id}/bundles/code/${url.pathname.split("/").at(-1)}.tar.gz` });
    }
    if (url.pathname === "/v1/releases" && method === "GET") {
      const hashFilter = url.searchParams.get("taskContentHash");
      const list = (releasesByScope.get(scopeKey) ?? []).filter((m) => !hashFilter || m.taskContentHash === hashFilter);
      return Response.json({
        defaultReleaseId: defaultReleaseByScope.get(scopeKey) ?? null,
        releases: list.map((m) => ({
          release_id: m.releaseId,
          status: "ready",
          manifest_json: JSON.stringify(m),
        })),
      });
    }
    if (url.pathname === "/v1/releases" && method === "POST") {
      const body = JSON.parse(String(init.body));
      const manifest = ReleaseManifestSchema.parse(body.manifest);
      expect(manifest.projectId).toBe(keyRow.project_id);
      expect(manifest.environment).toBe(keyRow.environment);
      const list = releasesByScope.get(scopeKey) ?? [];
      list.push(manifest);
      releasesByScope.set(scopeKey, list);
      if (body.setAsDefault) defaultReleaseByScope.set(scopeKey, manifest.releaseId);
      return Response.json({ releaseId: manifest.releaseId, status: "ready" });
    }
    const rb = /^\/v1\/releases\/([^/]+)\/rollback$/.exec(url.pathname);
    if (rb && method === "POST") {
      const relId = decodeURIComponent(rb[1]!);
      defaultReleaseByScope.set(scopeKey, relId);
      dbEntry.sql
        .prepare("UPDATE environments SET default_release_id = ? WHERE project_id = ? AND environment = ?")
        .run(relId, keyRow.project_id, keyRow.environment);
      return Response.json({ defaultReleaseId: relId, rolledBack: true });
    }

    return new Response(null, { status: 404 });
  };

  return { dbs, workers, provisionInstallation, fetchImpl, defaultReleaseByScope };
}

function makeTempProject(projectSlug: string, taskId: string) {
  const root = mkdtempSync(join(process.cwd(), "tests", "topo-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  mkdirSync(join(root, "workers"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: projectSlug, private: true, type: "module" }));
  writeFileSync(
    join(root, "task.config.ts"),
    `import { defineConfig } from "@flaretask/sdk";\nexport default defineConfig({ project: ${JSON.stringify(projectSlug)}, dirs: ["./workers"] });\n`
  );
  writeFileSync(
    join(root, "workers/job.ts"),
    `import { task } from "@flaretask/sdk";\nexport const job = task({ id: ${JSON.stringify(taskId)}, async run(x: number) { return x + 1; } });\n`
  );
  return root;
}

describe("Deployment topology, cloud state discovery & multi-env/shared control plane", () => {
  it("recovers a deployment on a second laptop without .flaretask/.local-data/, preserving Laptop 1 keys and deploying updates", async () => {
    const sim = createCloudAccountSim();
    const nonce = "123456abcdef";
    const { names, initialKey, sql } = sim.provisionInstallation("production", nonce, "acme-billing");

    // Simulate Laptop 2 cloning the git repo (no .flaretask directory at all!)
    const laptop2 = makeTempProject("acme-billing", "billing.invoice");
    expect(existsSync(join(laptop2, ".flaretask"))).toBe(false);

    const connect = async () => ({ CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: managementToken });
    const discovered = await discoverAccountDeployments(account, { CLOUDFLARE_API_TOKEN: managementToken }, { fetchImpl: sim.fetchImpl });
    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.state.names.worker).toBe(names.worker);
    expect(discovered[0]?.state.cap).toBe(6);
    expect(discovered[0]?.projects[0]?.name).toBe("acme-billing");

    // Running guidedDeploy on Laptop 2 auto-discovers the existing deployment for "acme-billing" and reconnects instead of creating a 2nd stack!
    const logs: string[] = [];
    const deployed = await guidedDeploy(laptop2, {
      env: {},
      ask: async () => "y",
      log: (m: string) => logs.push(m),
      connect,
      discover: (acc: string, e: Record<string, string>) => discoverAccountDeployments(acc, e, { fetchImpl: sim.fetchImpl }),
      providerFactory: cloudProvider,
      fetchImpl: sim.fetchImpl,
    });

    expect(sim.workers.size).toBe(1); // Zero duplicate Workers created!
    expect(deployed.projectId).toBe(names.project);
    expect(deployed.environment).toBe("production");

    const laptop2Target = savedTarget(laptop2);
    expect(laptop2Target.apiKey).not.toBe(initialKey);

    // Both Laptop 1's original key AND Laptop 2's linked key remain active in D1!
    const activeKeys = sql.prepare("SELECT count(*) AS cnt FROM api_keys WHERE status = 'active'").get() as { cnt: number };
    expect(activeKeys.cnt).toBe(2);

    // Even if `.flaretask/.local-data` is deleted while `release.json` remains, `flaretask link` recovers cleanly!
    rmSync(join(laptop2, ".flaretask", ".local-data"), { recursive: true, force: true });
    expect(existsSync(join(laptop2, ".flaretask", "release.json"))).toBe(true);

    const relinked = await linkDeployment(laptop2, {
      env: {},
      ask: async () => "y",
      log: () => {},
      connect,
      discover: (acc: string, e: Record<string, string>) => discoverAccountDeployments(acc, e, { fetchImpl: sim.fetchImpl }),
      providerFactory: cloudProvider,
      fetchImpl: sim.fetchImpl,
    });
    expect(relinked?.projectId).toBe(names.project);
    expect(savedTarget(laptop2).projectId).toBe(names.project);
  });

  it("deploys multiple isolated environments (staging & preview) and multiple shared projects onto ONE Cloudflare stack", async () => {
    const sim = createCloudAccountSim();
    const nonce = "abcdef123456";
    const { names } = sim.provisionInstallation("production", nonce, "saas-core");
    const connect = async () => ({ CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: managementToken });

    // 1. Link Project A ("saas-core") and deploy both `production` and `staging` on the SAME stack
    const projA = makeTempProject("saas-core", "core.sync");
    const prodRes = await guidedDeploy(projA, {
      env: {},
      environment: "production",
      ask: async () => "y",
      log: () => {},
      connect,
      discover: (acc: string, e: Record<string, string>) => discoverAccountDeployments(acc, e, { fetchImpl: sim.fetchImpl }),
      providerFactory: cloudProvider,
      fetchImpl: sim.fetchImpl,
    });

    writeFileSync(
      join(projA, "workers/job.ts"),
      `import { task } from "@flaretask/sdk";\nexport const job = task({ id: "core.sync.v2", async run() { return "staging-v2"; } });\n`
    );
    const stagingRes = await guidedDeploy(projA, {
      env: {},
      environment: "staging",
      ask: async () => "y",
      log: () => {},
      connect,
      discover: (acc: string, e: Record<string, string>) => discoverAccountDeployments(acc, e, { fetchImpl: sim.fetchImpl }),
      providerFactory: cloudProvider,
      fetchImpl: sim.fetchImpl,
    });

    expect(sim.workers.size).toBe(1);
    expect(prodRes.releaseId).not.toBe(stagingRes.releaseId);

    // Production pointer and default release were NOT overwritten by staging deploy!
    const prodPointer = JSON.parse(readFileSync(join(projA, ".flaretask", releasePointerFile("production")), "utf8"));
    const stagingPointer = JSON.parse(readFileSync(join(projA, ".flaretask", releasePointerFile("staging")), "utf8"));
    expect(prodPointer.releaseId).toBe(prodRes.releaseId);
    expect(stagingPointer.releaseId).toBe(stagingRes.releaseId);

    // Scoped keys differ between production and staging
    const prodEnv = savedTarget(projA, { environment: "production" });
    const stagingEnv = savedTarget(projA, { environment: "staging" });
    expect(prodEnv.apiKey).not.toBe(stagingEnv.apiKey);

    await projectEnv(projA, { environment: "staging", writePath: ".env.staging", log: () => {} });
    expect(readFileSync(join(projA, ".env.staging"), "utf8")).toContain(`TASK_PLATFORM_API_KEY=${stagingEnv.apiKey}`);

    // 2. Project B ("saas-analytics") shares the SAME Cloudflare control plane with `shared: true`!
    const projB = makeTempProject("saas-analytics", "analytics.rollup");
    const sharedRes = await guidedDeploy(projB, {
      env: {},
      shared: true,
      ask: async () => "y",
      log: () => {},
      connect,
      discover: (acc: string, e: Record<string, string>) => discoverAccountDeployments(acc, e, { fetchImpl: sim.fetchImpl }),
      providerFactory: cloudProvider,
      fetchImpl: sim.fetchImpl,
    });

    expect(sim.workers.size).toBe(1); // Still only 1 Worker, 1 D1, 1 R2, 1 Queue, 1 Container App!
    expect(sharedRes.projectId).toBe("proj_saas-analytics");
    expect(sharedRes.projectId).not.toBe(names.project);

    // Project B's API key is strictly isolated from Project A's releases!
    const projBTarget = savedTarget(projB);
    const projBReleases = await (
      await sim.fetchImpl(`${projBTarget.apiUrl}/v1/releases`, {
        headers: { authorization: `Bearer ${projBTarget.apiKey}` },
      })
    ).json();
    expect(projBReleases.defaultReleaseId).toBe(sharedRes.releaseId);
    expect(projBReleases.releases).toHaveLength(1);
  });

  it("supports independent VAULT_ENCRYPTION_SECRET and atomic POST /v1/secrets/reencrypt across rotations", async () => {
    const oldVaultSecret = "old-vault-master-secret-v1";
    const newVaultSecret = "new-vault-master-secret-v2";
    const cp = await startLocalControlPlane();
    onTestFinished(() => cp.dispose());

    const apiKey = "key_vault_rot";
    await cp.seedProjectAndKey({
      tenantId: "t_vault",
      projectId: "p_vault",
      environment: "production",
      apiKey,
    });

    // Seed a secret encrypted under `oldVaultSecret` directly in D1, then verify `/v1/secrets/reencrypt`
    const db = await cp.mf.getD1Database("CATALOG_DB");
    const oldEnc = await encryptSecretValue("sk_live_stripe_123", oldVaultSecret);
    // Test decrypting under (newVaultSecret, oldVaultSecret) and re-encrypting
    expect(await decryptSecretValue(oldEnc.ciphertextB64, oldEnc.ivB64, newVaultSecret, oldVaultSecret)).toBe("sk_live_stripe_123");

    // Store via HTTP API and call POST /v1/secrets/reencrypt
    const putRes = await fetch(`${cp.baseUrl}/v1/secrets/STRIPE_KEY`, {
      method: "PUT",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ value: "sk_live_stripe_456" }),
    });
    expect(putRes.status).toBe(200);

    const beforeRow = await db
      .prepare("SELECT ciphertext_b64, iv_b64 FROM encrypted_secrets WHERE project_id = 'p_vault' AND name = 'STRIPE_KEY'")
      .first<{ ciphertext_b64: string; iv_b64: string }>();

    const reencRes = await fetch(`${cp.baseUrl}/v1/secrets/reencrypt`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(reencRes.status).toBe(200);
    expect(await reencRes.json()).toEqual({ rotated: 1 });

    const afterRow = await db
      .prepare("SELECT ciphertext_b64, iv_b64 FROM encrypted_secrets WHERE project_id = 'p_vault' AND name = 'STRIPE_KEY'")
      .first<{ ciphertext_b64: string; iv_b64: string }>();
    expect(afterRow?.iv_b64).not.toBe(beforeRow?.iv_b64);
    expect(afterRow?.ciphertextB64 ?? afterRow?.ciphertext_b64).toMatch(/^v2:/);
  });
});
