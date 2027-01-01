import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecutePayload } from "@flaretask/protocol";
import { sha256Hex, signScopedToken } from "../apps/control-plane/src/lib/auth.js";
import { startLocalControlPlane, type LocalControlPlaneHarness } from "./helpers/local-miniflare.js";

describe("Runner authentication with the local bypass disabled", () => {
  let cp: LocalControlPlaneHarness;
  const pool = "self-hosted:auth";
  const devPool = "dev:auth";
  const tenantId = "owner";
  const projectId = "invoice";
  const runnerId = "agent";
  const admin = "test-project-key";
  const token = "test-agent-token";
  const secret = "test-auth-signing-key";
  const revokePath = `/v1/pools/${encodeURIComponent(pool)}/runners/${runnerId}/revoke`;

  beforeEach(async () => {
    cp = await startLocalControlPlane({ LOCAL_RUNNER_AUTH_BYPASS: "0", JWT_SIGNING_SECRET: secret });
    for (const [project, environment, apiKey] of [
      [projectId, "staging", admin], [projectId, "dev", "dev-key"], [projectId, "prod", "prod-key"],
      ["other", "dev", "other-key"], [projectId, "limited", "limited-key"],
    ]) {
      await cp.seedProjectAndKey({ tenantId, projectId: project, environment, apiKey });
    }
    const db = await cp.mf.getD1Database("CATALOG_DB");
    await db.prepare(`UPDATE api_keys SET scopes_json = '["runs:read"]' WHERE environment = 'limited'`).run();
    await cp.seedPoolAndRunner({ poolId: pool, tenantId, kind: "self-hosted", allowedProjects: [projectId], runnerId });
    await cp.seedPoolAndRunner({ poolId: devPool, tenantId, kind: "dev", allowedProjects: [projectId], runnerId: "placeholder" });
    await db.prepare("UPDATE runners SET token_hash = ? WHERE runner_id = ?")
      .bind(await sha256Hex(token), runnerId).run();
  });
  afterEach(async () => cp?.dispose());

  function post(path: string, key?: string, body = {}) {
    return fetch(cp.baseUrl + path, {
      method: "POST", headers: key ? { authorization: `Bearer ${key}` } : {},
      body: JSON.stringify(body),
    });
  }

  function connect(poolId: string, id: string, key: string): Promise<WebSocket> {
    const params = new URLSearchParams({ runnerId: id, token: key });
    const socket = new WebSocket(`${cp.wsBaseUrl}/v1/pools/${encodeURIComponent(poolId)}/connect?${params}`);
    return new Promise((resolve, reject) => {
      socket.addEventListener("open", () => resolve(socket), { once: true });
      socket.addEventListener("error", () => reject(new Error("connection refused")), { once: true });
    });
  }

  function nextEvent(ws: WebSocket): Promise<string> {
    return new Promise((resolve) => {
      ws.addEventListener("message", (e) => resolve(JSON.parse(String(e.data)).type), { once: true });
      ws.addEventListener("close", (e) => resolve(`closed:${e.code}`), { once: true });
    });
  }

  function register(ws: WebSocket, id: string, kind: string, environment = "dev") {
    const response = nextEvent(ws);
    ws.send(JSON.stringify({
      type: "register", runnerId: id, runnerKind: kind, sessionId: "s1",
      protocolVersion: 2, arch: "linux/amd64", totalSlots: 1,
      ...(kind === "dev" ? { devScope: { projectId, environment } } : {}),
    }));
    return response;
  }

  it("binds the self-hosted runner to its credential, pool and registration frame", async () => {
    await expect(connect(pool, runnerId, "")).rejects.toThrow("connection refused");
    await expect(connect(pool, runnerId, "wrong")).rejects.toThrow("connection refused");
    await expect(connect(pool, "wrong", token)).rejects.toThrow("connection refused");
    await expect(connect("self-hosted:other", runnerId, token)).rejects.toThrow("connection refused");
    const ws = await connect(pool, runnerId, token);
    expect(await register(ws, "other", "self-hosted")).toBe("closed:4003");
  });

  it("binds dev runners to the authorized non-production project and environment", async () => {
    for (const key of ["prod-key", "other-key", "limited-key", token]) {
      await expect(connect(devPool, "dev1", key)).rejects.toThrow("connection refused");
    }
    const wrongKind = await connect(devPool, "dev2", "dev-key");
    expect(await register(wrongKind, "dev2", "self-hosted")).toBe("closed:4003");
    const wrongScope = await connect(devPool, "dev3", "dev-key");
    expect(await register(wrongScope, "dev3", "dev", "staging")).toBe("closed:4003");
    const dev = await connect(devPool, "dev4", "dev-key");
    expect(await register(dev, "dev4", "dev")).toBe("registered");
    dev.close();
  });

  it("rejects read-only JWTs on all test administration routes", async () => {
    const readToken = await signScopedToken({
      scope: "run:read", sub: "test", tenantId, projectId, environment: "staging",
      runId: "run_s0_readonly01", exp: Math.floor(Date.now() / 1000) + 60,
    }, secret);
    for (const path of ["/v1/dev/run-alarm", "/v1/dev/empty-r2", revokePath]) {
      expect((await post(path, readToken)).status).toBe(403);
    }
  });

  it("delivers scoped secrets to the authorized project only and never to a dev runner", async () => {
    const digest = "a".repeat(64);
    const bundle = { sha256: digest, r2Key: "test", sizeBytes: 1 };
    for (const [project, environment, key] of [
      [projectId, "staging", admin], [projectId, "dev", "dev-key"], ["other", "dev", "other-key"],
    ]) {
      const publish = await post("/v1/releases", key, {
        status: "ready", setAsDefault: true,
        manifest: {
          schemaVersion: 2, projectId: project, environment, releaseId: `rel_${project}_${environment}`,
          taskContentHash: digest, runtimeProfile: "node22-slim", runtimeImageDigest: `sha256:${digest}`,
          createdAt: new Date().toISOString(), codeBundle: bundle, depsBundles: { "linux/amd64": bundle },
          tasks: [{ id: "check", entrypoint: "entry.mjs", exportName: "check", pool }],
        },
      });
      expect(publish.status).toBe(200);
    }
    const task = { taskId: "check", input: {} };
    expect((await post("/v1/runs", "other-key", task)).status).toBe(403);
    for (const [poolId, id, credential, key, kind] of [
      [pool, runnerId, token, admin, "self-hosted"], [devPool, "dev5", "dev-key", "dev-key", "dev"],
    ]) {
      const store = await fetch(cp.baseUrl + "/v1/secrets/TEST_MARKER", {
        method: "PUT", headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ value: "marker", allowedPools: [poolId] }),
      });
      expect(store.status).toBe(200);
      const ws = await connect(poolId, id, credential);
      try {
        expect(await register(ws, id, kind)).toBe("registered");
        const frame = new Promise<{type: string; payload: ExecutePayload}>((resolve) =>
          ws.addEventListener("message", (e) => resolve(JSON.parse(String(e.data))), { once: true })
        );
        expect((await post("/v1/runs", key, { ...task, poolOverride: poolId })).status).toBe(202);
        const { type, payload } = await frame;
        expect(type).toBe("execute");
        expect(payload.projectId).toBe(projectId);
        expect(payload.secrets?.TEST_MARKER).toBe(kind === "dev" ? undefined : "marker");
      } finally {
        ws.close(1000, "test completed");
      }
    }
  });

  it("requires a permitted project key to revoke the runner and blocks reconnect", async () => {
    const ws = await connect(pool, runnerId, token);
    expect(await register(ws, runnerId, "self-hosted")).toBe("registered");
    expect((await post(revokePath)).status).toBe(401);
    expect((await post(revokePath, "other-key")).status).toBe(403);
    expect((await post(revokePath, "limited-key")).status).toBe(403);
    expect((await post(revokePath.replace(encodeURIComponent(pool), "other"), admin)).status).toBe(403);
    const kick = nextEvent(ws);
    expect((await post(revokePath, admin)).status).toBe(200);
    expect(await kick).toBe("kick");
    await expect(connect(pool, runnerId, token)).rejects.toThrow("connection refused");
  });
});
