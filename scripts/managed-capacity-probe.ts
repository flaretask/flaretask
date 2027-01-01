/**
 * Run only on a disposable Worker with MANAGED_MAX_INSTANCES=1. Requires keys for
 * staging and other in proj_workflow. The probe never switches the default release.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isTerminalRunStatus, type RunDetail, type RunStatus } from "@flaretask/protocol";
import { createTasksClient } from "@flaretask/sdk";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";

let stage = "check sandbox settings";
async function probe() {
  const { FT_LIVE_URL: apiUrl, FT_LIVE_KEY: first, FT_LIVE_OTHER_KEY: second } = process.env;
  delete process.env.FT_LIVE_KEY;
  delete process.env.FT_LIVE_OTHER_KEY;
  assert.ok(apiUrl && /^https:\/\/ft-sched-test-[a-f0-9]{10}\.[a-z0-9-]+\.workers\.dev$/.test(apiUrl));
  assert.equal(new URL(apiUrl).hostname, process.env.FT_LIVE_CONFIRM_HOST, "Confirm the disposable host with FT_LIVE_CONFIRM_HOST");
  assert.ok(first && second && first !== second);
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.ok(url.origin === apiUrl && url.pathname.startsWith("/v1/"));
    const timeout = AbortSignal.timeout(45_000);
    return fetch(input, { ...init, redirect: "error", signal: init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout });
  };
  const local = path.resolve(".local-data");
  fs.mkdirSync(local, { recursive: true });
  const root = fs.mkdtempSync(path.join(local, "ft-capacity-"));
  const projectRoot = path.join(root, "fixture");
  try {
    fs.mkdirSync(path.join(projectRoot, "tasks"), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, "tasks", "hold.ts"), `
      import { task } from "@flaretask/sdk";
      export const hold = task({
        id: "capacity.hold", pool: "cloudflare", maxDuration: "120s", retry: { maxAttempts: 1 },
        async run({ ms }: { ms: number }) {
          if (![0, 55000].includes(ms)) throw Error("Unexpected duration");
          await new Promise(resolve => setTimeout(resolve, ms));
          return { ms };
        }
      });
    `);
    async function scope(environment: string, apiKey: string) {
      const config = { apiUrl: apiUrl!, apiKey, fetchImpl };
      const { releaseId, manifest } = await deployProjectRelease({
        ...config, projectRoot, projectId: "proj_workflow", environment, dirs: ["tasks"],
        outDir: path.join(root, environment), setAsDefault: false,
      });
      assert.equal(manifest.environment, environment);
      assert.equal(manifest.tasks[0]?.pool, "cloudflare");
      const client = createTasksClient({ ...config, preferredReleaseId: releaseId, defaultReleaseMode: "strict" });
      const trigger = async (ms: number) => {
        const run = await client.trigger("capacity.hold", { ms }, { idempotencyKey: randomUUID() });
        assert.equal(run.releaseId, releaseId);
        assert.equal(run.deduplicated, false);
        return run.id;
      };
      const wait = async (id: string, expected: RunStatus, options: {
        deadline?: number;
        observe?: (run: RunDetail) => void;
      } = {}) => {
        const deadline = options.deadline ?? performance.now() + 150_000;
        for (;;) {
          const run = await client.getRun(id);
          assert.equal(run.projectId, "proj_workflow");
          assert.equal(run.environment, environment);
          assert.equal(run.releaseId, releaseId);
          assert.equal(run.taskId, "capacity.hold");
          assert.equal(run.pool, "cloudflare");
          if (run.status === "queued") assert.equal(run.attemptCount, 0);
          options.observe?.(run);
          assert.ok(performance.now() < deadline);
          if (run.status === expected) {
            assert.equal(run.attemptCount, 1);
            return run;
          }
          assert.ok(!isTerminalRunStatus(run.status));
          await delay(options.observe ? 250 : 1000);
        }
      };
      return { environment, client, trigger, wait };
    }
    stage = "deploy both fixtures";
    const a = await scope("staging", first);
    const b = await scope("other", second);

    // A lease is granted before the new container boots. If we miss that
    // transition, the first running or completed timestamp is only an upper bound.
    const admissionLimitMs = 12_000;
    const fastLimitMs = 40_000;
    async function fast(target: typeof a, label: string) {
      stage = label;
      const start = performance.now();
      const id = await target.trigger(0);
      console.log("RUN", label, id);
      let admitted: RunDetail | undefined;
      const done = await target.wait(id, "succeeded", {
        deadline: start + fastLimitMs,
        observe(run) {
          if (run.status === "queued") {
            assert.ok(performance.now() - start < admissionLimitMs);
          } else {
            admitted ??= run;
          }
        },
      });
      assert.ok(done.output?.kind === "inline");
      assert.deepEqual(done.output.json, { ms: 0 });
      assert.ok(admitted && admitted.attemptCount === 1);
      const serverMs = done.updatedAtMs - done.createdAtMs;
      const admissionUpperBoundMs = admitted.updatedAtMs - done.createdAtMs;
      const sawLease = admitted.status === "leased";
      const timing = {
        id, environment: target.environment, attempts: done.attemptCount,
        createdAtMs: done.createdAtMs, completedAtMs: done.updatedAtMs,
        serverMs, elapsedMs: Math.round(performance.now() - start),
        admissionUpperBoundMs,
        queueMs: sawLease ? admissionUpperBoundMs : null,
        leaseToCompletionMs: sawLease ? serverMs - admissionUpperBoundMs : null,
      };
      console.log("FAST", JSON.stringify(timing));
      assert.ok(admissionUpperBoundMs >= 0 && admissionUpperBoundMs < admissionLimitMs);
      assert.ok(serverMs >= admissionUpperBoundMs && serverMs < fastLimitMs);
      assert.ok(timing.elapsedMs < fastLimitMs);
      return timing;
    }
    // Do not let the first idle reservation age out before applying pressure.
    const seed = await fast(a, "seed staging");
    const toOther = await fast(b, "staging to other");
    const toStaging = await fast(a, "other to staging");
    const handoff = { admissionLimitMs, fastLimitMs, seed, toOther, toStaging };

    stage = "start long task";
    const long = await a.trigger(55_000);
    await a.wait(long, "running");
    const begin = Date.now();
    const queued = await b.trigger(0);
    console.log("RUN", long, queued);
    stage = "isolate environments";
    await assert.rejects(a.client.getRun(queued), { status: 404 });
    await assert.rejects(b.client.getRun(long), { status: 404 });
    stage = "protect active task beyond the 45 second startup window";
    let samples = 0;
    do {
      const waiting = await b.client.getRun(queued);
      assert.equal(waiting.status, "queued");
      assert.equal(waiting.attemptCount, 0);
      samples++;
      await delay(1_500);
    } while (Date.now() - begin < 49_000);
    const held = Date.now() - begin;
    const stillWaiting = await b.client.getRun(queued);
    assert.equal(stillWaiting.status, "queued");
    assert.equal(stillWaiting.attemptCount, 0);
    const done = await a.wait(long, "succeeded");
    assert.ok(done.output?.kind === "inline");
    assert.deepEqual(done.output.json, { ms: 55_000 });
    stage = "reclaim idle slot";
    const resumed = await b.wait(queued, "succeeded");
    assert.ok(resumed.output?.kind === "inline");
    assert.deepEqual(resumed.output.json, { ms: 0 });
    stage = "cancel running task";
    const cancelled = await b.trigger(55_000);
    await b.wait(cancelled, "running");
    const cancelStart = performance.now();
    await b.client.cancelRun(cancelled);
    await b.wait(cancelled, "cancelled");
    const cancellationMs = Math.round(performance.now() - cancelStart);
    const reuse = await fast(b, "same slot after cancellation");
    const afterCancel = await fast(a, "transfer after cancellation");
    console.log(JSON.stringify({
      long, queued, samples, held, cancelled, cancellationMs, next: reuse.id,
      handoff: { ...handoff, reuse, afterCancel }, ok: true,
    }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

probe().catch(() => {
  console.error("Managed capacity probe failed during", stage);
  process.exitCode = 1;
});
