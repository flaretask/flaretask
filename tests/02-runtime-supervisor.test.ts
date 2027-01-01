import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAttemptId,
  createLeaseId,
  createRunId,
  type ExecutePayload,
} from "@flaretask/protocol";
import { spawnIsolatedAttempt } from "../apps/runtime-supervisor/src/child-executor.js";
import {
  createSupervisorServer,
  verifySha256,
} from "../apps/runtime-supervisor/src/index.js";

function makePayload(overrides: Partial<ExecutePayload> = {}): ExecutePayload {
  return {
    runId: createRunId(0),
    projectId: "proj_sup",
    environment: "staging",
    taskId: "demo.task",
    releaseId: "rel_v1",
    attemptId: createAttemptId(),
    attemptNumber: 1,
    leaseId: createLeaseId(),
    leaseDurationSec: 60,
    timeoutSec: 30,
    slotId: "managed-0",
    idempotencyKey: "idem-sup-1",
    runtimeProfile: "node22-slim",
    input: { kind: "inline", json: { value: 42 }, sizeBytes: 12 },
    attemptToken: "tok_attempt",
    completedSteps: {},
    ...overrides,
  };
}

describe("02 · Runtime Supervisor: child-process isolation, secrets, checkpoints & hard kill", () => {
  it("injects secrets over stdin without polluting host env and replays durable step checkpoints", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-sup-sec-"));
    try {
      const entry = path.join(tmp, "task.mjs");
      fs.writeFileSync(
        entry,
        `export const t = {
          __kind: "task_platform_task",
          id: "demo.task",
          async run(input, ctx) {
            ctx.logger.info("running step");
            const s1 = await ctx.step.run("fetch-tax", async () => "LIVE_RECOMPUTED");
            const s2 = await ctx.step.run("fresh-step", async () => input.value * 2);
            return { s1, s2, secret: process.env.SUPER_SECRET_KEY };
          }
        };`
      );

      const logs: string[] = [];
      const handle = spawnIsolatedAttempt({
        payload: makePayload({
          completedSteps: {
            "fetch-tax": { kind: "inline", json: "CACHED_TAX_V1", sizeBytes: 15 },
          },
        }),
        entryModulePath: entry,
        cwd: tmp,
        secrets: { SUPER_SECRET_KEY: "sk_live_only_in_child" },
        onLog: (_stream, line) => logs.push(line),
      });

      const res = await handle.promise;
      expect(res.ok).toBe(true);
      expect(res.output).toEqual({
        s1: "CACHED_TAX_V1",
        s2: 84,
        secret: "sk_live_only_in_child",
      });
      expect(logs.some((l) => l.includes("running step"))).toBe(true);
      expect(process.env.SUPER_SECRET_KEY).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("isolates module/global singleton state between consecutive attempts", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-sup-iso-"));
    try {
      const entry = path.join(tmp, "leak.mjs");
      fs.writeFileSync(
        entry,
        `export const t = {
          __kind: "task_platform_task",
          id: "demo.task",
          async run(input) {
            const before = globalThis.__sharedLeak ?? null;
            globalThis.__sharedLeak = input.tag;
            return { before, after: globalThis.__sharedLeak };
          }
        };`
      );

      const r1 = await spawnIsolatedAttempt({
        payload: makePayload({ input: { kind: "inline", json: { tag: "attempt-1" }, sizeBytes: 20 } }),
        entryModulePath: entry,
        cwd: tmp,
      }).promise;

      const r2 = await spawnIsolatedAttempt({
        payload: makePayload({ input: { kind: "inline", json: { tag: "attempt-2" }, sizeBytes: 20 } }),
        entryModulePath: entry,
        cwd: tmp,
      }).promise;

      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r1.output).toEqual({ before: null, after: "attempt-1" });
      expect(r2.output).toEqual({ before: null, after: "attempt-2" });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("hard-kills uncooperative hanging task via SIGTERM -> SIGKILL on cancel", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-sup-kill-"));
    try {
      const entry = path.join(tmp, "hang.mjs");
      fs.writeFileSync(
        entry,
        `export const t = {
          __kind: "task_platform_task",
          id: "demo.task",
          async run() {
            await new Promise((r) => setTimeout(r, 60_000));
            return { never: true };
          }
        };`
      );

      const handle = spawnIsolatedAttempt({
        payload: makePayload(),
        entryModulePath: entry,
        cwd: tmp,
        cancelGraceMs: 200,
      });

      await new Promise((r) => setTimeout(r, 150));
      await handle.cancel("user_cancelled");
      const res = await handle.promise;

      expect(res.ok).toBe(false);
      expect(res.killedByCancel).toBe(true);
      expect(res.error?.code).toBe("CANCELLED_OR_TIMEOUT");
      expect(res.error?.retryable).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces hard timeoutSec automatically and reports OOM exit code 137 cleanly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-sup-oom-"));
    try {
      const timeoutEntry = path.join(tmp, "slow.mjs");
      fs.writeFileSync(
        timeoutEntry,
        `export const t = { __kind: "task_platform_task", id: "demo.task", async run() { await new Promise((r) => setTimeout(r, 30_000)); } };`
      );
      const timeoutRes = await spawnIsolatedAttempt({
        payload: makePayload({ timeoutSec: 1 }),
        entryModulePath: timeoutEntry,
        cwd: tmp,
        cancelGraceMs: 150,
      }).promise;
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.killedByCancel).toBe(true);

      const oomEntry = path.join(tmp, "oom.mjs");
      fs.writeFileSync(
        oomEntry,
        `export const t = { __kind: "task_platform_task", id: "demo.task", async run() { process.exit(137); } };`
      );
      const oomRes = await spawnIsolatedAttempt({
        payload: makePayload(),
        entryModulePath: oomEntry,
        cwd: tmp,
      }).promise;
      expect(oomRes.ok).toBe(false);
      expect(oomRes.exitCode).toBe(137);
      expect(oomRes.error?.code).toBe("OOM_KILLED");
      expect(oomRes.error?.retryable).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("verifies bundle SHA-256 integrity and enforces lease-fenced HTTP /execute & /cancel", async () => {
    const bytes = Buffer.from("immutable-bundle-contents");
    const goodHash = crypto.createHash("sha256").update(bytes).digest("hex");
    expect(verifySha256(bytes, goodHash)).toBe(true);
    expect(verifySha256(Buffer.from("tampered"), goodHash)).toBe(false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tp-sup-http-"));
    const entry = path.join(tmp, "sleep.mjs");
    fs.writeFileSync(
      entry,
      `export const t = { __kind: "task_platform_task", id: "demo.task", async run() { await new Promise((r) => setTimeout(r, 15_000)); return { ok: true }; } };`
    );

    const server = createSupervisorServer({ cacheDir: path.join(tmp, "cache") });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const health = await fetch(`${base}/healthz`);
      expect(health.status).toBe(200);

      const payload = makePayload();
      const exec1 = await fetch(`${base}/execute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ executePayload: payload, entryModulePath: entry, cwd: tmp }),
      });
      expect(exec1.status).toBe(202);

      // Duplicate execute for same attemptId deduplicates cleanly
      const execDup = await fetch(`${base}/execute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ executePayload: payload, entryModulePath: entry, cwd: tmp }),
      });
      expect(execDup.status).toBe(202);
      expect(((await execDup.json()) as { deduplicated?: boolean }).deduplicated).toBe(true);

      // Wrong leaseId MUST NOT cancel the active attempt
      const badCancel = await fetch(`${base}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attemptId: payload.attemptId, leaseId: "lse_wrong_lease" }),
      });
      expect(((await badCancel.json()) as { terminated: boolean }).terminated).toBe(false);

      // Correct leaseId terminates cleanly
      const okCancel = await fetch(`${base}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attemptId: payload.attemptId, leaseId: payload.leaseId }),
      });
      expect(((await okCancel.json()) as { terminated: boolean }).terminated).toBe(true);
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
