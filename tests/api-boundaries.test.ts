import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex, signScopedToken, verifyScopedToken } from "../apps/control-plane/src/lib/auth.js";
import { startLocalControlPlane, type LocalControlPlaneHarness } from "./helpers/local-miniflare.js";

it("disables test administration and local console credentials in production, even on loopback", async () => {
  const cp = await startLocalControlPlane({ ENVIRONMENT: "production", LOCAL_RUNNER_AUTH_BYPASS: "1" });
  try {
    const apiKey = crypto.randomUUID();
    await cp.seedProjectAndKey({ tenantId: "tenant", projectId: "test", environment: "staging", apiKey });
    const bucket = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
    await bucket.put("retained", "private");
    for (const path of ["run-alarm", "empty-r2"]) {
      const res = await fetch(cp.baseUrl + "/v1/dev/" + path, {
        method: "POST", headers: { authorization: "Bearer " + apiKey },
      });
      expect(res.status).toBe(404);
    }
    expect(await bucket.head("retained")).toBeTruthy();
    const page = await fetch(cp.baseUrl + "/console");
    expect(await page.text()).toContain("const localDevelopment = false");
  } finally {
    await cp.dispose();
  }
});

describe("Gateway access and validation boundaries", () => {
  let cp: LocalControlPlaneHarness;
  const owner = crypto.randomUUID();
  const sibling = crypto.randomUUID();
  const foreign = crypto.randomUUID();
  const reader = crypto.randomUUID();
  const inputReader = crypto.randomUUID();
  const signingKey = crypto.randomUUID();
  const digest = "a".repeat(64);
  const bundle = { r2Key: `tenants/tenant/projects/alpha/bundles/code/${digest}.tar.gz`, sha256: digest, sizeBytes: 42 };
  const manifest = {
    schemaVersion: 2, projectId: "alpha", environment: "staging", releaseId: "rel_alpha",
    runtimeProfile: "node22-slim", runtimeImageDigest: "sha256:" + digest,
    taskContentHash: digest, codeBundle: bundle, depsBundles: {},
    tasks: [{ id: "report", entrypoint: "entry.mjs", exportName: "report" }],
    createdAt: new Date().toISOString(),
  };
  let runId: string;
  let publicToken: string;

  function api(key: string, path: string, method = "GET", body?: unknown) {
    return fetch(cp.baseUrl + "/v1/" + path, {
      method, headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }
  const release = (key: string, data: object) =>
    api(key, "releases", "POST", { status: "ready", setAsDefault: true, manifest: data });
  const trigger = { taskId: "report", input: { period: 7 }, delay: "1h" };

  beforeAll(async () => {
    cp = await startLocalControlPlane({ JWT_SIGNING_SECRET: signingKey, LOCAL_RUNNER_AUTH_BYPASS: "0" });
    for (const [tenantId, projectId, environment, apiKey] of [
      ["tenant", "alpha", "staging", owner],
      ["tenant", "alpha", "dev", sibling],
      ["other", "beta", "staging", foreign],
    ] as const) {
      await cp.seedProjectAndKey({ tenantId, projectId, environment, apiKey });
    }
    const db = await cp.mf.getD1Database("CATALOG_DB");
    await db.prepare(`INSERT INTO api_keys
      (key_id, tenant_id, project_id, environment, key_hash, scopes_json, status, created_at_ms)
      VALUES ('reader', 'tenant', 'alpha', 'staging', ?, '["runs:read"]', 'active', ?)`)
      .bind(await sha256Hex(reader), Date.now()).run();
    await db.prepare(`INSERT INTO api_keys
      (key_id, tenant_id, project_id, environment, key_hash, scopes_json, status, created_at_ms)
      VALUES ('input-reader', 'tenant', 'alpha', 'staging', ?, '["runs:input:read"]', 'active', ?)`)
      .bind(await sha256Hex(inputReader), Date.now()).run();
    expect((await release(owner, manifest)).status).toBe(200);
    const created = await api(owner, "runs", "POST", { ...trigger, issuePublicReadToken: {} });
    expect(created.status).toBe(202);
    const data = await created.json() as { runId: string; publicAccessToken: string };
    runId = data.runId;
    publicToken = data.publicAccessToken;
  });
  afterAll(async () => cp?.dispose());

  it("applies a read-only key only to its resource and a public token only to its run", async () => {
    expect((await api(reader, "runs")).status).toBe(200);
    expect((await api(reader, "runs/" + runId)).status).toBe(200);
    expect((await api(reader, "runs", "POST", trigger)).status).toBe(403);
    expect((await api(reader, "releases")).status).toBe(403);
    expect((await api(reader, "secrets")).status).toBe(403);
    expect((await api(reader, "dev/run-alarm", "POST", {})).status).toBe(403);
    expect((await api(publicToken, "runs")).status).toBe(403);
    expect((await api(publicToken, "runs/" + runId + "/cancel", "POST")).status).toBe(403);
    expect((await api(publicToken, "runs/" + runId)).status).toBe(200);
  });

  it("checks run ownership before listing blobs even when environments share a project", async () => {
    const bucket = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
    const root = "tenants/tenant/projects/alpha/";
    await bucket.put(root + "logs/" + runId + "/fixture.ndjson", '{"message":"ok"}');
    await bucket.put(root + "runs/" + runId + "/attempts/test/report.txt", "ok");
    for (const suffix of ["/logs", "/artifacts"]) {
      const path = "runs/" + runId + suffix;
      const own = await api(publicToken, path);
      expect(own.status).toBe(200);
      expect(await own.text()).toContain(suffix === "/logs" ? "message" : "downloadUrl");
      expect((await api(sibling, path)).status).toBe(404);
      expect((await api(foreign, path)).status).toBe(404);
    }
  });

  it("keeps replay input and diagnostics private and rejects unscoped or invalid reruns", async () => {
    const route = "runs/" + runId;
    for (const key of [publicToken, reader]) {
      expect((await api(key, route + "/replay", "POST")).status).toBe(403);
    }
    for (const key of [sibling, foreign]) {
      expect((await api(key, route + "/replay", "POST", { input: {} })).status).toBe(404);
    }
    for (const body of ["{", null, { releaseMode: "other" }, { poolOverride: "dev:stolen" }]) {
      expect((await api(owner, route + "/replay", "POST", body)).status).toBe(400);
    }
    for (const key of [owner, publicToken]) {
      const data = await (await api(key, route + "?diagnostics=1")).json() as object;
      expect(Object.hasOwn(data, "diagnostics")).toBe(key === owner);
      expect(JSON.stringify(data)).not.toMatch(/"(?:inputRef|inputRefJson|inputHash|period|leaseId)"/);
    }
  });

  it("requires a dedicated input scope, limits the environment and forbids caching", async () => {
    const path = "runs/" + runId + "/input";
    for (const key of [publicToken, reader]) expect((await api(key, path)).status).toBe(403);
    for (const key of [foreign, sibling]) expect((await api(key, path)).status).toBe(404);
    for (const key of [inputReader, owner]) {
      const res = await api(key, path);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toContain("no-store");
      expect(await res.json()).toEqual({ runId, input: trigger.input });
    }
    expect((await api(inputReader, "runs")).status).toBe(403);
    expect((await api(inputReader, "runs/" + runId + "/replay", "POST")).status).toBe(403);
    const ns = await cp.mf.getDurableObjectNamespace("SCHEDULER_DO");
    const wrongTenant = await ns.get(ns.idFromName("alpha:staging:s0")).fetch("https://scheduler.internal/replay-source", {
      method: "POST", body: JSON.stringify({ runId, tenantId: "other", projectId: "alpha", environment: "staging" }),
    });
    expect(wrongTenant.status).toBe(404);
  });

  it("refuses missing or corrupt input and can explicitly replace it with null", async () => {
    const input = { report: "x".repeat(150_000) };
    const bucket = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
    const hash = await sha256Hex(JSON.stringify(input));
    const path = "tenants/tenant/projects/alpha/inputs/" + hash + ".json";
    const pool = "self-hosted:replay";
    await cp.seedPoolAndRunner({
      poolId: pool, tenantId: "tenant", kind: "self-hosted", allowedProjects: ["alpha"], runnerId: "replay",
    });
    const created = await api(owner, "runs", "POST", {
      ...trigger, input, poolOverride: pool, queueOverride: "reports", tags: ["batch"], concurrencyKey: "team-a",
    });
    const original = await created.json() as { runId: string };
    const route = "runs/" + original.runId + "/replay";
    const reveal = () => api(inputReader, "runs/" + original.runId + "/input");
    expect(await (await reveal()).json()).toEqual({ runId: original.runId, input });
    await bucket.put(path, JSON.stringify({ report: "y".repeat(150_000) }));
    expect((await reveal()).status).toBe(409);
    const bad = await api(owner, route, "POST");
    expect(bad.status).toBe(409);
    expect(await bad.json()).toEqual({ error: "REPLAY_INPUT_INVALID" });
    await bucket.delete(path);
    expect((await reveal()).status).toBe(410);
    const missing = await api(owner, route, "POST");
    expect(missing.status).toBe(410);
    expect(await missing.json()).toEqual({ error: "REPLAY_INPUT_UNAVAILABLE" });
    const replaced = await api(owner, route, "POST", { input: null });
    expect(replaced.status).toBe(202);
    const replay = await replaced.json() as { runId: string };
    const detail = await (await api(owner, "runs/" + replay.runId)).json();
    expect(detail).toMatchObject({
      replayedFrom: original.runId, parentRunId: null, pool, queueName: "reports",
      concurrencyKey: "team-a", tags: ["batch"], releaseId: manifest.releaseId,
    });
    const ns = await cp.mf.getDurableObjectNamespace("SCHEDULER_DO");
    const grant = await ns.get(ns.idFromName("alpha:staging:s0")).fetch("https://scheduler.internal/grant-lease", {
      method: "POST", body: JSON.stringify({ runId: replay.runId, runnerId: "replay", slotId: "s" }),
    });
    expect(await grant.json()).toMatchObject({ executePayload: { input: { kind: "inline", json: null } } });
  });

  it("does not let a project change another project's release or point at its bundle", async () => {
    expect((await release(sibling, manifest)).status).toBe(403);
    const other = { ...manifest, projectId: "beta", releaseId: "rel_beta" };
    expect((await release(foreign, other)).status).toBe(403);
    const ownBundle = { ...bundle, r2Key: bundle.r2Key.replace("tenant/projects/alpha", "other/projects/beta") };
    expect((await release(foreign, { ...other, releaseId: manifest.releaseId, codeBundle: ownBundle })).status).toBe(409);
    expect((await api(foreign, "releases/" + manifest.releaseId + "/drain", "POST")).status).toBe(404);
    expect(await (await api(foreign, "releases")).json()).toMatchObject({ defaultReleaseId: null, releases: [] });
  });

  it("validates schedules before publishing or rolling back the default release", async () => {
    const invalid = { ...manifest, releaseId: "rel_bad_schedule",
      schedules: [{ id: "daily", taskId: "report", cron: "0 0 * * *", timezone: "Invalid/Zone" }] };
    expect((await release(owner, invalid)).status).toBe(400);
    const db = await cp.mf.getD1Database("CATALOG_DB");
    await db.prepare(`INSERT INTO releases
      (release_id, project_id, environment, task_content_hash, status, runtime_profile, runtime_image_digest,
       manifest_json, created_at_ms, updated_at_ms)
      VALUES (?, 'alpha', 'staging', ?, 'ready', 'node22-slim', ?, ?, 1, 1)`)
      .bind(invalid.releaseId, digest, invalid.runtimeImageDigest, JSON.stringify(invalid)).run();
    expect((await api(owner, "releases/" + invalid.releaseId + "/rollback", "POST")).status).toBe(400);
    expect(await (await api(owner, "releases")).json()).toMatchObject({ defaultReleaseId: manifest.releaseId });
  });

  it("rejects malformed JSON and typed bodies before changing releases or secrets", async () => {
    for (const [path, method, value] of [
      ["runs", "POST", "{"], ["secrets/LABEL", "PUT", null],
      ["secrets/LABEL", "PUT", { value: "test", allowedPools: "cloudflare" }],
      ["releases", "POST", { manifest: {}, status: "ready" }],
      ["releases", "POST", { manifest, status: "unknown" }],
      ["releases", "POST", { manifest, status: "ready", setAsDefault: "false" }],
    ] as const) {
      const res = await api(owner, path, method, value);
      expect(res.status, path).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(await (await api(owner, "secrets")).json()).toMatchObject({ secrets: [] });
  });

  it("returns a client error on malformed identifiers, filters, cursors and wait timeouts", async () => {
    for (const path of [
      "runs/not-an-id", "runs/%ZZ/logs", "runs/invalid/artifacts", "runs/invalid/wait",
      "runs?cursor=invalid!", "runs?limit=NaN", "runs?limit=1.2", "runs?status=unknown",
      "runs/" + runId + "/wait?timeoutSec=NaN",
    ]) {
      const res = await api(owner, path);
      expect(res.status, path).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect((await api(owner, "runs?status=DELAYED&limit=1")).status).toBe(200);
    expect((await api(owner, "runs/invalid/cancel", "POST")).status).toBe(400);
    expect((await api(owner, "runs/invalid/replay", "POST")).status).toBe(400);
  });

  it("rejects incomplete attempt callbacks and stale child waits", async () => {
    const token = await signScopedToken({
      sub: "runner", scope: "attempt:exec", tenantId: "tenant", projectId: "alpha",
      environment: "staging", runId, attemptId: "att_fixture", leaseId: "lease_fixture",
      exp: Math.floor(Date.now() / 1000) + 60,
    }, signingKey);
    for (const [op, body] of [
      ["complete", "{"], ["complete", { ok: "true" }], ["step", {}],
      ["heartbeat", { progressPct: 101 }],
    ] as const) {
      expect((await api(token, "attempts/" + op, "POST", body)).status).toBe(400);
    }
    expect((await api(token, "attempts/child/" + runId + "/wait?timeoutSec=1")).status).toBe(409);
  });

  it("allows a pinned workflow to finish during drain while rejecting new roots and stale leases", async () => {
    const releaseId = "rel_wf_drain";
    const pool = "self-hosted:workflow-drain";
    await cp.seedPoolAndRunner({
      poolId: pool, tenantId: "tenant", kind: "self-hosted", allowedProjects: ["alpha"], runnerId: "wf-drain",
    });
    const published = await api(owner, "releases", "POST", {
      status: "ready", setAsDefault: false,
      manifest: {
        ...manifest, releaseId, taskContentHash: "b".repeat(64),
        tasks: [...manifest.tasks, { id: "review", workflow: true, entrypoint: "entry.mjs", exportName: "review" }],
      },
    });
    expect(published.status).toBe(200);
    const root = { taskId: "review", input: null, preferredReleaseId: releaseId, poolOverride: pool };
    const response = await api(owner, "runs", "POST", root);
    expect(response.status).toBe(202);
    const parent = await response.json() as { runId: string };
    const ns = await cp.mf.getDurableObjectNamespace("SCHEDULER_DO");
    const grant = await ns.get(ns.idFromName("alpha:staging:s0")).fetch("https://scheduler.internal/grant-lease", {
      method: "POST", body: JSON.stringify({
        runId: parent.runId, runnerId: "wf-drain", slotId: "slot", runnerKind: "self-hosted",
      }),
    });
    const { executePayload: { attemptToken: token } } = await grant.json() as { executePayload: { attemptToken: string } };
    expect((await api(token, "attempts/ack", "POST", {})).status).toBe(200);
    const drained = await api(owner, "releases/" + releaseId + "/drain", "POST");
    expect(await drained.json()).toMatchObject({ activeRefCount: 1 });
    expect((await api(owner, "runs", "POST", { ...root, parentRunId: parent.runId })).status).toBe(410);
    const child = await api(token, "attempts/trigger-child", "POST", { ...trigger, preferredReleaseId: manifest.releaseId });
    expect(child.status).toBe(202);
    const submitted = await child.json() as { runId: string; releaseId: string };
    expect(submitted.releaseId).toBe(releaseId);
    await api(owner, "runs/" + submitted.runId + "/cancel", "POST");
    expect((await api(token, "attempts/complete", "POST", { ok: true })).status).toBe(200);
    expect((await api(token, "attempts/trigger-child", "POST", trigger)).status).toBe(409);
  });

  it("allows active attempts to wait only for their own children and to refer only to their own outputs", async () => {
    const pool = "self-hosted:boundaries";
    await cp.seedPoolAndRunner({
      poolId: pool, tenantId: "tenant", kind: "self-hosted", allowedProjects: ["alpha"], runnerId: "local",
    });
    const queued = await api(owner, "runs", "POST", { taskId: "report", input: null, poolOverride: pool });
    const parent = await queued.json() as { runId: string };
    const ns = await cp.mf.getDurableObjectNamespace("SCHEDULER_DO");
    const grant = await ns.get(ns.idFromName("alpha:staging:s0")).fetch("https://scheduler.internal/grant-lease", {
      method: "POST", body: JSON.stringify({
        runId: parent.runId, runnerId: "local", slotId: "slot", runnerKind: "self-hosted",
      }),
    });
    expect(grant.status).toBe(200);
    const { executePayload: { attemptToken: token } } = await grant.json() as { executePayload: { attemptToken: string } };
    expect((await api(token, "attempts/ack", "POST", {})).status).toBe(200);
    expect((await api(token, "attempts/child/" + runId + "/wait?timeoutSec=1")).status).toBe(404);
    const child = await api(token, "attempts/trigger-child", "POST", trigger);
    expect(child.status).toBe(202);
    const { runId: childId } = await child.json() as { runId: string };
    expect((await api(owner, "runs/" + childId + "/cancel", "POST")).status).toBe(200);
    expect(await (await api(token, "attempts/child/" + childId + "/wait")).json()).toMatchObject({
      runId: childId, parentRunId: parent.runId, status: "cancelled",
    });
    const output = { kind: "r2", ...bundle };
    expect((await api(token, "attempts/step", "POST", { stepKey: "test", output })).status).toBe(403);
    expect((await api(token, "attempts/complete", "POST", { ok: true, output })).status).toBe(403);
    expect((await api(token, "attempts/complete", "POST", { ok: true })).status).toBe(200);
    expect((await api(token, "attempts/child/" + childId + "/wait")).status).toBe(409);
  });

  it("validates delay before creating offloaded input objects", async () => {
    const bucket = await cp.mf.getR2Bucket("ARTIFACTS_BUCKET");
    const input = "x".repeat(150 * 1024);
    for (const delay of ["invalid", "999999999999999999999d"]) {
      const res = await api(owner, "runs", "POST", { taskId: "report", input, delay });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "INVALID_DELAY" });
      expect((await bucket.list({ prefix: "tenants/tenant/projects/alpha/inputs/" })).objects).toHaveLength(0);
    }
  });

  it("does not accept empty scoped identities or absent signing configuration", async () => {
    const claims = { sub: "reader", scope: "run:read" as const, tenantId: "tenant", projectId: "alpha",
      environment: "staging", runId: "", exp: Math.floor(Date.now() / 1000) + 60 };
    const invalid = await signScopedToken(claims, signingKey);
    expect(await verifyScopedToken(invalid, signingKey)).toBeNull();
    expect((await api(invalid, "secrets")).status).toBe(401);
    await expect(signScopedToken({ ...claims, runId })).rejects.toThrow();
  });
});
