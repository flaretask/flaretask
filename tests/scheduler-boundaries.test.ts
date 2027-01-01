import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TriggerTaskResponseSchema, type ExecutePayload, type RunDetail } from "@flaretask/protocol";
import worker from "../apps/control-plane/src/index.js";
import type { Env, OutboxQueueMessage } from "../apps/control-plane/src/env.js";
import type { EnqueueRunInput } from "../apps/control-plane/src/do/scheduler-do.js";
import { startLocalControlPlane, type LocalControlPlaneHarness } from "./helpers/local-miniflare.js";

// Exercise real SQLite-backed DO state without a live runner or a wall-clock lease timeout.
let cp: LocalControlPlaneHarness;
let request: (path: string, data?: unknown) => Promise<Response>;

beforeAll(async () => {
  cp = await startLocalControlPlane();
  const ns = await cp.mf.getDurableObjectNamespace("SCHEDULER_DO");
  const stub = ns.get(ns.idFromName("corner:local:s0"));
  request = async (path, data) => {
    const res = await stub.fetch("https://scheduler.internal" + path,
      data === undefined ? {} : {
        method: "POST", body: JSON.stringify(data), headers: { "content-type": "application/json" },
      });
    return new Response(await res.text(), { status: res.status });
  };
});
afterAll(async () => { await cp?.dispose(); });

function input(overrides: Partial<EnqueueRunInput> = {}): EnqueueRunInput {
  return {
    tenantId: "test", projectId: "corner", environment: "local", shardId: 0, taskId: "test.job",
    releaseId: randomUUID(), releaseReady: true, runtimeProfile: "node22-slim",
    pool: "dev:corner", concurrencyKey: null, idempotencyKey: randomUUID(), inputHash: "h",
    inputRef: { kind: "inline", json: true, sizeBytes: 4 }, maxAttempts: 2, timeoutSec: 60,
    leaseDurationSec: 30, disconnectGraceSec: 0, scheduledForMs: null, releaseWaitTimeoutSec: 60,
    primaryRegion: "enam", retryRandomize: false, retryInitialDelayMs: 60000,
    callbackOrigin: cp.baseUrl, ...overrides,
  };
}
async function post(path: string, data: unknown, status = 200) {
  const res = await request(path, data);
  const body = await res.text();
  expect(res.status, path + " returned " + body.slice(0, 150)).toBe(status);
  return JSON.parse(body);
}
async function enqueue(overrides?: Partial<EnqueueRunInput>): Promise<string> {
  return (await post("/enqueue", input(overrides), 202)).runId;
}
async function detail(runId: string): Promise<RunDetail> {
  return (await request("/runs/" + runId)).json();
}
async function lease(runId: string, ack = true) {
  const { executePayload: payload } = await post("/grant-lease", {
    runId, runnerId: "local", runnerKind: "dev", slotId: randomUUID(),
  }) as { executePayload: ExecutePayload };
  const ids = { runId, attemptId: payload.attemptId, leaseId: payload.leaseId };
  if (ack) await post("/ack", ids);
  return { ids, payload };
}
async function expectIndex(runId: string, status: string, code: string | null = null) {
  const db = await cp.mf.getD1Database("CATALOG_DB");
  await expect.poll(async () => db.prepare(
    "SELECT status, error_code FROM run_read_index WHERE run_id=?"
  ).bind(runId).first(), { timeout: 5000, interval: 75 }).toEqual({ status, error_code: code });
}

it("collapses concurrent submissions even across version changes and rejects a different input", async () => {
  const spec = input();
  const replies = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    request("/enqueue", { ...spec, releaseId: "version-" + i }).then(async r => TriggerTaskResponseSchema.parse(await r.json()))));
  expect(replies.filter(r => !r.deduplicated)).toHaveLength(1);
  expect(new Set(replies.map(r => r.runId)).size).toBe(1);
  expect(new Set(replies.map(r => r.releaseId)).size).toBe(1);
  await post("/enqueue", { ...spec, inputHash: "other" }, 409);
  await post("/cancel", { runId: replies[0]!.runId });
});

it("keeps a cancelling attempt in its queue slot across duplicate cancels until confirmation", async () => {
  const queue = { queueName: "cancel", queueConcurrencyLimit: 1 };
  const runId = await enqueue(queue);
  const { ids } = await lease(runId);
  const next = await enqueue(queue);
  for (let i = 0; i < 2; i++)
    expect(await post("/cancel", { runId })).toMatchObject({ status: "cancelling" });
  expect(await post("/grant-lease", { runId: next, runnerId: "test", slotId: "other" }, 409))
    .toMatchObject({ error: "CONCURRENCY_LIMIT_REACHED" });
  expect(await post("/cancel-confirmed", { ...ids, leaseId: "wrong" })).toMatchObject({ accepted: false });
  await post("/complete", { ...ids, ok: true }, 409);
  expect(await post("/cancel-confirmed", ids)).toMatchObject({ accepted: true });
  await post("/complete", { ...ids, ok: true }, 409);
  expect((await detail(runId)).status).toBe("cancelled");
  const b = await lease(next);
  await post("/complete", { ...b.ids, ok: true });
});

it("publishes forced cancellation to the Dashboard and refuses late heartbeats and completion", async () => {
  const runId = await enqueue();
  const { ids } = await lease(runId);
  await post("/cancel", { runId });
  await post("/dev/run-alarm", { forceExpireRunId: runId });
  expect(await detail(runId)).toMatchObject({ status: "cancelled", attemptCount: 1 });
  expect((await post("/heartbeat-batch", { leases: [ids] })).results[0])
    .toMatchObject({ valid: false, shouldCancel: true });
  await expectIndex(runId, "cancelled");
  await post("/complete", { ...ids, ok: true }, 409);
});

it.each(["RELEASE_WAIT_TIMEOUT", "RELEASE_BUILD_FAILED"])("indexes %s without a runner", async code => {
  const releaseId = randomUUID();
  const runId = await enqueue({ releaseReady: false, releaseId });
  if (code === "RELEASE_WAIT_TIMEOUT") await post("/dev/run-alarm", { forceExpireRunId: runId });
  else await post("/release-ready", { releaseId, ready: false });
  await post("/release-ready", { releaseId, ready: true });
  expect(await detail(runId)).toMatchObject({ status: "failed", attemptCount: 0, error: { code } });
  await expectIndex(runId, "failed", code);
});

it("keeps the original scheduled time when release readiness arrives before the delay", async () => {
  const releaseId = randomUUID(), scheduledForMs = Date.now() + 3600000;
  const runId = await enqueue({ releaseReady: false, releaseId, scheduledForMs });
  await post("/release-ready", { releaseId, ready: true });
  expect(await detail(runId)).toMatchObject({ status: "scheduled", scheduledForMs });
  await expectIndex(runId, "scheduled");
  await post("/cancel", { runId });
});

it("accepts only a running success, and retries preserve the first step result", async () => {
  const runId = await enqueue();
  const { ids } = await lease(runId, false);
  await post("/complete", { ...ids, ok: true }, 409);
  await post("/ack", ids);
  expect(await post("/ack", ids)).toMatchObject({ deduplicated: true });
  const step = { ...ids, stepKey: "pay", output: { kind: "inline", json: 3, sizeBytes: 1 } };
  await post("/step-commit", step);
  expect(await post("/step-commit", step)).toMatchObject({ accepted: true });
  await post("/step-commit", { ...step, output: { ...step.output, json: 4 } }, 409);
  await post("/complete", { ...ids, ok: false, error: { code: "RETRY", message: "retry", retryable: true } });
  await post("/dev/run-alarm", { forceImmediateRetryRunId: runId });
  const second = await lease(runId);
  expect(second.payload.completedSteps.pay).toEqual(step.output);
  await post("/step-commit", step, 409);
  const done = { ...second.ids, ok: true, output: step.output };
  await post("/complete", done);
  expect(await post("/complete", done)).toMatchObject({ accepted: true, deduplicated: true });
  expect(await detail(runId)).toMatchObject({ status: "succeeded", output: step.output, error: null });
});

it("keeps running and retry_wait visible, fences expired leases and exhausts the final ACK timeout", async () => {
  const runId = await enqueue();
  const { ids } = await lease(runId);
  await expectIndex(runId, "running");
  await post("/dev/run-alarm", { forceExpireRunId: runId });
  await expectIndex(runId, "retry_wait");
  await post("/dev/run-alarm", { forceImmediateRetryRunId: runId });
  const next = await lease(runId, false);
  await post("/ack", ids, 409);
  await post("/dev/run-alarm", { forceExpireRunId: runId });
  await post("/complete", { ...next.ids, ok: true }, 409);
  await expectIndex(runId, "failed", "ACK_TIMEOUT");
  const db = await cp.mf.getD1Database("CATALOG_DB");
  await expect.poll(() => db.prepare("SELECT error_code FROM dlq_entries WHERE run_id=?")
    .bind(runId).first("error_code"), { timeout: 3000 }).toBe("ACK_TIMEOUT");
});

it("accepts only this attempt's R2 outputs and replaces provided download links with a new signature", async () => {
  const runId = await enqueue(), { ids } = await lease(runId);
  const prefix = "tenants/test/projects/corner/runs/" + runId + "/attempts/";
  const output = {
    kind: "r2", sha256: "a".repeat(64), sizeBytes: 140000,
    r2Key: prefix + ids.attemptId + "/__output.json", presignedGetUrl: "https://expired.invalid/",
  };
  const other = { ...output, r2Key: prefix + "other/file" };
  await post("/step-commit", { ...ids, stepKey: "first", output: other }, 400);
  await post("/complete", { ...ids, ok: true, output: other }, 400);
  await post("/complete", { ...ids, ok: true, output });
  const result = (await detail(runId)).output;
  expect(result?.kind).toBe("r2");
  if (result?.kind === "r2") expect(new URL(result.presignedGetUrl!).origin).toBe(cp.baseUrl);
});

it("survives out-of-order, duplicate and same-millisecond queue deliveries", async () => {
  const db = await cp.mf.getD1Database("CATALOG_DB");
  const runId = "projection-" + randomUUID();
  const evt: OutboxQueueMessage = {
    runId, projectId: "corner", tenantId: "test", environment: "local", taskId: "test.job",
    pool: "dev:corner", releaseId: "rel", attemptCount: 1, timestampMs: 900,
    eventId: "e", eventType: "run.updated", status: "running",
  };
  const send = async (...items: Partial<OutboxQueueMessage>[]) => {
    let acked = 0;
    await worker.queue({ messages: items.map(item => ({
      body: { ...evt, ...item }, ack() { acked++; }, retry() { throw Error("unexpected retry"); },
    })) } as never, { CATALOG_DB: db } as unknown as Env);
    expect(acked).toBe(items.length);
  };
  await send({}, { status: "leased" }, { status: "queued", attemptCount: 0, timestampMs: 899 });
  const status = () => db.prepare("SELECT status FROM run_read_index WHERE run_id=?").bind(runId).first("status");
  expect(await status()).toBe("running");
  const done = { status: "succeeded", eventType: "run.succeeded" } as const;
  await send(done, done, { status: "queued", attemptCount: 0 }, { timestampMs: 901 });
  expect(await status()).toBe("succeeded");
  // A resumed workflow visits queued, leased and running within attempt 1.
  // An older wait may arrive after the second running notification.
  const workflowId = "flow-" + randomUUID();
  const event = (status: string, timestampMs: number) => ({ runId: workflowId, workflow: true, status, timestampMs });
  const current = () => db.prepare("SELECT status FROM run_read_index WHERE run_id=?").bind(workflowId).first("status");
  await send(event("waiting", 1101), event("running", 1100));
  expect(await current()).toBe("waiting");
  await send(event("queued", 1102), event("running", 1104), event("leased", 1103), event("waiting", 1101));
  expect(await current()).toBe("running");
  await send(event("cancelled", 1105), event("waiting", 1102));
  expect(await current()).toBe("cancelled");
});


async function openRunner(id: string) {
  const ws = new WebSocket(cp.wsBaseUrl + "/v1/pools/dev%3A" + id + "/connect?runnerId=" + id);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(Error("local runner connection failed"));
  });
  return ws;
}

it("closes invalid JSON frames with a protocol error", async () => {
  const ws = await openRunner("bad-frame");
  try {
    const closed = new Promise<number>(resolve => { ws.onclose = ev => resolve(ev.code); });
    ws.send("{");
    await expect(closed).resolves.toBe(4002);
  } finally { ws.close(); }
}, 4000);

it("never double-books a single slot, even with a stale capacity report and simultaneous demands", async () => {
  const runnerId = "capacity";
  const ws = await openRunner(runnerId);
  const received: ExecutePayload[] = [];
  const completed: boolean[] = [];
  const session = { runnerId, sessionId: "capacity-session" };
  const send = (data: unknown) => ws.send(JSON.stringify(data));
  ws.onmessage = event => {
    const msg = JSON.parse(String(event.data));
    if (msg.type === "execute") received.push(msg.payload);
    if (msg.type === "completeAck") completed.push(msg.accepted);
  };
  try {
    send({ type: "register", ...session, runnerKind: "dev", totalSlots: 1, protocolVersion: 2,
      arch: "linux/amd64", devScope: { projectId: "corner", environment: "local" } });
    const pool = "dev:" + runnerId;
    const first = await enqueue({ pool });
    await expect.poll(() => received[0]?.runId).toBe(first);
    const pending = await Promise.all(Array.from({ length: 4 }, () => enqueue({ pool })));
    send({ type: "reportCapacity", ...session, freeSlots: 1, activeAttempts: [] });
    for (let i = 0; i <= pending.length; i++) {
      await expect.poll(() => received.length).toBeGreaterThan(i);
      const { runId, attemptId, leaseId, slotId } = received[i]!;
      const ids = { runId, attemptId, leaseId, slotId };
      send({ type: "ack", ...ids });
      await expect.poll(async () => (await detail(runId)).status).toBe("running");
      expect(received).toHaveLength(i + 1);
      send({ type: "complete", ...ids, ok: true, output: { kind: "inline", json: 1, sizeBytes: 1 } });
      await expect.poll(() => completed[i]).toBe(true);
    }
    expect(new Set(received.map(p => p.runId))).toEqual(new Set([first, ...pending]));
  } finally { ws.close(); }
});

it("fences duplicate suspension and stale completions while preserving the logical retry budget", async () => {
  const releaseId = randomUUID();
  const runId = await enqueue({ releaseId, workflow: true });
  const { ids } = await lease(runId);
  const suspend = { kind: "sleep", key: "0:sleep", untilMs: Date.now() + 86400000 };
  const message = { ...ids, ok: true, suspend };
  await post("/complete", { ...message, ok: false }, 400);
  await post("/complete", { ...message, output: { kind: "inline", json: true, sizeBytes: 4 } }, 400);
  expect(await post("/complete", message)).toMatchObject({ accepted: true, status: "waiting" });
  expect(await post("/complete", message)).toMatchObject({ deduplicated: true, status: "waiting" });
  await post("/complete", { ...message, leaseId: "stale" }, 409);
  await post("/complete", { ...ids, ok: true }, 409);
  expect(await (await request("/release-refs?releaseId=" + releaseId)).json()).toMatchObject({ activeRefCount: 1 });
  await expectIndex(runId, "waiting");
  await post("/dev/run-alarm", { forceExpireRunId: runId });
  const resumed = await lease(runId);
  expect(resumed.payload.attemptNumber).toBe(1);
  expect(resumed.ids.leaseId).not.toEqual(ids.leaseId);
  expect(resumed.ids.attemptId).not.toEqual(ids.attemptId);
  expect(resumed.payload.workflowResumes).toEqual({ [suspend.key]: { outcome: "ready", wait: suspend } });
  expect(await post("/complete", message)).toMatchObject({ deduplicated: true, status: "running" });
  await post("/complete", { ...message, ...resumed.ids }, 409);
  await post("/complete", { ...resumed.ids, ok: false });
  await post("/dev/run-alarm", { forceImmediateRetryRunId: runId });
  const retry = await lease(runId);
  expect(retry.payload.attemptNumber).toBe(2);
  expect(retry.payload.workflowResumes).toEqual(resumed.payload.workflowResumes);
  await post("/complete", { ...retry.ids, ok: true });
  await expectIndex(runId, "succeeded");
  expect(await (await request("/release-refs?releaseId=" + releaseId)).json()).toMatchObject({ activeRefCount: 0 });
});

it("resumes a child that finished before registration and rejects an unrelated run", async () => {
  const releaseId = randomUUID();
  const runId = await enqueue({ releaseId, workflow: true });
  const { ids } = await lease(runId);
  const wait = (childId: string) => ({ ...ids, ok: true, suspend: { kind: "child", key: "0:child", runId: childId } });
  const other = await enqueue({ releaseId });
  await post("/complete", wait(other), 409);
  await post("/cancel", { runId: other });
  const child = await enqueue({ releaseId, parentRunId: runId, workflowParent: ids });
  await post("/complete", { ...(await lease(child)).ids, ok: true });
  expect(await post("/complete", wait(child))).toMatchObject({ status: "queued" });
  const resumed = await lease(runId);
  expect(resumed.payload.workflowResumes?.["0:child"]).toEqual({ outcome: "ready", wait: wait(child).suspend });
  await post("/complete", { ...resumed.ids, ok: true });
});

it("never turns a late approval into a decision for a later round of the same name", async () => {
  const runId = await enqueue({ workflow: true });
  const suspend = { kind: "event", name: "publish", key: "0:event", approval: true, timeoutMs: 60000 };
  await post("/complete", { ...(await lease(runId)).ids, ok: true, suspend });
  await post("/dev/run-alarm", { forceExpireRunId: runId });
  const resumed = await lease(runId);
  expect(resumed.payload.workflowResumes?.[suspend.key]?.outcome).toBe("timeout");
  const event = { name: suspend.name, waitKey: suspend.key, idempotencyKey: "old", data: true };
  expect(await post("/workflow-event", { runId, event })).toMatchObject({ accepted: false });
  const next = { ...suspend, key: "1:event" };
  await post("/complete", { ...resumed.ids, ok: true, suspend: next });
  expect(await post("/workflow-event", { runId, event })).toMatchObject({ accepted: false, status: "waiting" });
  expect((await detail(runId)).waitingFor).toEqual(next);
  const decisions = await Promise.all([true, false].map(data => post("/workflow-event", {
    runId, event: { ...event, waitKey: next.key, idempotencyKey: "decision-" + data, data },
  })));
  expect(decisions.filter(d => d.accepted)).toHaveLength(1);
  const final = await lease(runId);
  expect(final.payload.workflowResumes?.[next.key]?.data).toBe(decisions[0].accepted);
  await post("/complete", { ...final.ids, ok: true });
});

it("caps jitter and an oversized initial delay at the configured maximum", async () => {
  const runId = await enqueue({ retryInitialDelayMs: 30000, retryMaxDelayMs: 500, retryRandomize: true });
  const { ids } = await lease(runId);
  const result = await post("/complete", { ...ids, ok: false });
  const run = await detail(runId);
  expect(result.nextRetryMs - run.updatedAtMs).toBe(500);
  await post("/cancel", { runId });
});
