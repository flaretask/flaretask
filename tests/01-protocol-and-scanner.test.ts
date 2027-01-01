import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ReleaseManifestSchema,
  assertRunTransition,
  canTransitionRelease,
  canTransitionRun,
  createRunId,
  isTerminalRunStatus,
  parseRunId,
  selectShard,
  type ExecutePayload,
} from "@flaretask/protocol";
import { scanProjectTasks } from "../packages/cli/src/scanner.js";
import { DevPullRunner } from "../packages/cli/src/dev-runner.js";
import { signScopedToken, verifyScopedToken } from "../apps/control-plane/src/lib/auth.js";
import { buildHardenedDockerArgs } from "../apps/self-hosted-agent/src/docker-runner.js";

describe("01 · Protocol: shard-aware IDs, state machines & two-layer manifest", () => {
  it("encodes and parses shardId inside runId and deterministically shards keys", () => {
    const id0 = createRunId(0);
    const id12 = createRunId(12);
    expect(parseRunId(id0).shardId).toBe(0);
    expect(parseRunId(id12).shardId).toBe(12);
    expect(() => parseRunId("invalid-id")).toThrow(/Malformed runId/);

    expect(selectShard("invoice:order-1", 1)).toBe(0);
    const sA = selectShard("invoice:order-99", 16);
    const sB = selectShard("invoice:order-99", 16);
    expect(sA).toBe(sB);
    expect(sA).toBeGreaterThanOrEqual(0);
    expect(sA).toBeLessThan(16);
  });

  it("enforces Run state machine transitions and terminal immutability", () => {
    expect(canTransitionRun("waiting_release", "queued")).toBe(true);
    expect(canTransitionRun("waiting_release", "failed")).toBe(true);
    expect(canTransitionRun("queued", "leased")).toBe(true);
    expect(canTransitionRun("leased", "running")).toBe(true);
    expect(canTransitionRun("running", "cancelling")).toBe(true);
    expect(canTransitionRun("cancelling", "cancelled")).toBe(true);

    // Terminal states cannot be overwritten by stale completions or retries
    for (const terminal of ["succeeded", "failed", "cancelled"] as const) {
      expect(isTerminalRunStatus(terminal)).toBe(true);
      expect(canTransitionRun(terminal, "succeeded")).toBe(false);
      expect(canTransitionRun(terminal, "running")).toBe(false);
      expect(() => assertRunTransition(terminal, "queued")).toThrow(/Illegal run state/);
    }
  });

  it("enforces Two-Phase Tombstone Release GC transitions (eliminating TOCTOU races)", () => {
    expect(canTransitionRelease("building", "verifying")).toBe(true);
    expect(canTransitionRelease("verifying", "ready")).toBe(true);
    expect(canTransitionRelease("ready", "draining")).toBe(true);
    expect(canTransitionRelease("draining", "tombstoned")).toBe(true);
    expect(canTransitionRelease("tombstoned", "purged")).toBe(true);

    // Cannot jump straight from ready -> tombstoned or ready -> purged without draining
    expect(canTransitionRelease("ready", "tombstoned")).toBe(false);
    expect(canTransitionRelease("ready", "purged")).toBe(false);
  });

  it("validates two-layer ReleaseManifest (arch-keyed depsBundles + pinned sha256 runtime)", () => {
    const h = "a".repeat(64);
    const valid = ReleaseManifestSchema.safeParse({
      schemaVersion: 2,
      releaseId: "rel_v1",
      projectId: "proj_demo",
      environment: "production",
      taskContentHash: h,
      runtimeProfile: "node22-slim",
      runtimeImageDigest: `sha256:${h}`,
      codeBundle: { sha256: h, r2Key: "code/a.tar.zst", sizeBytes: 2048 },
      depsBundles: {
        "linux/amd64": { sha256: h, r2Key: "deps/amd64.tar.zst", sizeBytes: 40960 },
        "linux/arm64": { sha256: h, r2Key: "deps/arm64.tar.zst", sizeBytes: 40960 },
      },
      tasks: [
        { id: "invoice.generate", entrypoint: "workers/invoice.ts", exportName: "generateInvoice" },
      ],
      createdAt: new Date().toISOString(),
    });
    expect(valid.success).toBe(true);

    // Mutable :latest tags MUST fail schema validation
    const unpinned = ReleaseManifestSchema.safeParse({
      ...(valid.success ? valid.data : {}),
      runtimeImageDigest: "node22-slim:latest",
    });
    expect(unpinned.success).toBe(false);
  });
});

describe("01 · CLI Scanner: dependency graph, content hash dedup & Next.js diagnostics", () => {
  it("keeps taskContentHash identical when only frontend UI changes, and updates codeHash (not depsHash) on lib edits", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-hash-"));
    try {
      const exampleDir = path.resolve(process.cwd(), "examples/nextjs-invoice");
      fs.cpSync(exampleDir, tmp, { recursive: true });

      const baseline = scanProjectTasks({ projectRoot: tmp });
      expect(baseline.allTaskIds).toEqual(["invoice.daily-reconcile", "invoice.generate"]);
      expect(baseline.trackedSourceFiles).toEqual(["lib/invoice.ts", "workers/invoice.ts"]);
      expect(baseline.diagnostics).toEqual([]);

      // 1. Edit frontend app/page.tsx -> ZERO change to codeHash, depsHash, or taskContentHash!
      fs.appendFileSync(path.join(tmp, "app/page.tsx"), "\n// button color changed\n");
      const afterUiEdit = scanProjectTasks({ projectRoot: tmp });
      expect(afterUiEdit.taskContentHash).toBe(baseline.taskContentHash);
      expect(afterUiEdit.codeHash).toBe(baseline.codeHash);
      expect(afterUiEdit.depsHash).toBe(baseline.depsHash);

      // 2. Edit shared lib/invoice.ts -> codeHash & taskContentHash change, depsHash stays cached!
      fs.appendFileSync(path.join(tmp, "lib/invoice.ts"), "\n// tax logic updated\n");
      const afterLibEdit = scanProjectTasks({ projectRoot: tmp });
      expect(afterLibEdit.codeHash).not.toBe(baseline.codeHash);
      expect(afterLibEdit.taskContentHash).not.toBe(baseline.taskContentHash);
      expect(afterLibEdit.depsHash).toBe(baseline.depsHash);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("flags duplicate task IDs and forbidden Next.js request-bound imports", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-diag-"));
    try {
      fs.mkdirSync(path.join(tmp, "workers"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ name: "tmp" }));
      fs.writeFileSync(
        path.join(tmp, "workers/a.ts"),
        `import { cookies } from "next/headers";\nimport { revalidatePath } from "next/cache";\nexport const t1 = task({ id: "dup.job", async run() { return [cookies(), revalidatePath("/")]; } });`
      );
      fs.writeFileSync(
        path.join(tmp, "workers/b.ts"),
        `export const t2 = task({ id: "dup.job", async run() { return 1; } });`
      );

      const scan = scanProjectTasks({ projectRoot: tmp });
      expect(scan.duplicateTaskIds).toEqual(["dup.job"]);
      expect(scan.diagnostics.map((d) => d.specifier).sort()).toEqual([
        "next/cache",
        "next/headers",
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("01 · Security Guards: DevPullRunner, Docker hardening & Scoped JWT", () => {
  it("blocks `cli dev` pull runner from binding to production environments", () => {
    for (const env of ["prod", "production", "PRODUCTION"]) {
      expect(
        () =>
          new DevPullRunner({
            projectRoot: path.resolve(process.cwd(), "examples/nextjs-invoice"),
            controlPlaneWsUrl: "ws://127.0.0.1:8787/v1/pools/dev/connect",
            devToken: "dev-tok",
            projectId: "proj_1",
            environment: env,
          })
      ).toThrow(/production/i);
    }
  });

  it("enforces @sha256 image digest pinning and hardened Docker sandbox flags", () => {
    const payload: ExecutePayload = {
      runId: createRunId(0),
      projectId: "proj_1",
      environment: "prod",
      taskId: "invoice.generate",
      releaseId: "rel_1",
      attemptId: "att_0001",
      attemptNumber: 1,
      leaseId: "lse_0001",
      leaseDurationSec: 60,
      timeoutSec: 300,
      slotId: "slot-0",
      idempotencyKey: "idem-1",
      runtimeProfile: "node22-slim",
      input: { kind: "inline", json: {}, sizeBytes: 2 },
      attemptToken: "tok",
      completedSteps: {},
    };

    expect(() =>
      buildHardenedDockerArgs({
        runtimeImageRef: "ghcr.io/task-platform/node22-slim:latest",
        payload,
        bundleCacheHostDir: "/var/lib/task-runner/cache",
      })
    ).toThrow(/sha256/i);

    const args = buildHardenedDockerArgs({
      runtimeImageRef: `ghcr.io/task-platform/node22-slim@sha256:${"b".repeat(64)}`,
      payload,
      bundleCacheHostDir: "/var/lib/task-runner/cache",
    });

    expect(args).toContain("--read-only");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges:true");
    expect(args).toContain("--pids-limit");
    expect(args).toContain("platform.managed=true");
    expect(args).toContain(`platform.lease_id=${payload.leaseId}`);
    expect(args.join(" ")).not.toContain("docker.sock");
  });

  it("verifies scoped JWT tokens and rejects expired or tampered tokens", async () => {
    const secret = "unit-test-hmac-secret";
    const valid = await signScopedToken(
      {
        sub: "public:run_s0_1234567890ab",
        scope: "run:read",
        tenantId: "t1",
        projectId: "p1",
        environment: "prod",
        runId: "run_s0_1234567890ab",
        exp: Math.floor(Date.now() / 1000) + 60,
      },
      secret
    );
    expect((await verifyScopedToken(valid, secret))?.runId).toBe("run_s0_1234567890ab");
    expect(await verifyScopedToken(valid, "wrong-secret")).toBeNull();
    expect(await verifyScopedToken(`${valid}tamper`, secret)).toBeNull();

    const expired = await signScopedToken(
      {
        sub: "public:run_s0_1234567890ab",
        scope: "run:read",
        tenantId: "t1",
        projectId: "p1",
        environment: "prod",
        runId: "run_s0_1234567890ab",
        exp: Math.floor(Date.now() / 1000) - 10,
      },
      secret
    );
    expect(await verifyScopedToken(expired, secret)).toBeNull();
  });
});
