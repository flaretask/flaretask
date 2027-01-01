import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTerminalRunStatus, parseRunId, type RunStatus } from "@flaretask/protocol";
import { createTasksClient, type TaskOutput } from "@flaretask/sdk";
import { createSupervisorServer } from "../apps/runtime-supervisor/src/index.js";
import { SelfHostedAgent } from "../apps/self-hosted-agent/src/index.js";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import type { review, timer } from "./fixtures/workflow/flows/review.js";
import { startLocalControlPlane, type LocalControlPlaneHarness } from "./helpers/local-miniflare.js";

describe("Durable workflows · local Worker, SQLite scheduler, R2 bundles and real child processes", () => {
  const project = { projectId: "proj_workflow", tenantId: "tenant_workflow", environment: "staging" };
  const apiKey = "local-workflow-key";
  const otherKey = "local-foreign-key";
  const poolId = "self-hosted:workflow";
  const runnerId = "workflow-agent";
  let cp: LocalControlPlaneHarness;
  let agent: SelfHostedAgent;
  let supervisor: Server;
  let cache: string;
  let client: ReturnType<typeof createTasksClient>;
  let originalRelease: string;

  async function startAgent() {
    agent = new SelfHostedAgent({
      poolWsUrl: cp.wsBaseUrl + "/v1/pools/" + encodeURIComponent(poolId) + "/connect",
      controlPlaneHttpUrl: cp.baseUrl,
      runnerId,
      runnerToken: "agent-secret",
      totalSlots: 1,
      capabilities: [],
      cacheDir: path.join(cp.tempDir, "agent"),
      executionMode: "process",
    });
    await agent.start();
  }

  function deploy(dirs: string[]) {
    return deployProjectRelease({
      projectRoot: path.resolve("tests/fixtures/workflow"),
      dirs,
      outDir: path.join(cp.tempDir, "build-" + dirs.join("-")),
      projectId: project.projectId,
      environment: project.environment,
      apiUrl: cp.baseUrl,
      apiKey,
      setAsDefault: true,
    });
  }

  beforeAll(async () => {
    cache = fs.mkdtempSync(path.join(os.tmpdir(), "flaretask-workflow-"));
    supervisor = createSupervisorServer({ cacheDir: cache });
    await new Promise<void>((resolve) => supervisor.listen(0, "127.0.0.1", resolve));
    const { port } = supervisor.address() as AddressInfo;
    cp = await startLocalControlPlane({ LOCAL_SUPERVISOR_URL: "http://127.0.0.1:" + port });
    await cp.seedProjectAndKey({ ...project, apiKey, shardCount: 2 });
    await cp.seedProjectAndKey({ ...project, apiKey: otherKey, environment: "development" });
    await cp.seedPoolAndRunner({
      poolId, runnerId, tenantId: project.tenantId, kind: "self-hosted", allowedProjects: [project.projectId],
    });
    const release = await deploy(["tasks", "flows"]);
    expect(release.manifest.tasks.filter((t) => t.workflow).map((t) => t.id).sort()).toEqual([
      "workflow.deadline", "workflow.inbox", "workflow.nested", "workflow.publication", "workflow.review", "workflow.timer",
    ]);
    originalRelease = release.releaseId;
    client = createTasksClient({
      apiUrl: cp.baseUrl, apiKey, preferredReleaseId: originalRelease, defaultReleaseMode: "strict",
    });
    await startAgent();
  });

  afterAll(async () => {
    await agent?.stop();
    supervisor?.close();
    await cp?.dispose();
    if (cache) fs.rmSync(cache, { recursive: true, force: true });
  });

  async function reach(runId: string, status: RunStatus) {
    const deadline = Date.now() + 15_000;
    let run = await client.getRun(runId);
    while (run.status !== status && !isTerminalRunStatus(run.status) && Date.now() < deadline) {
      await delay(60);
      run = await client.getRun(runId);
    }
    expect(run.status, JSON.stringify(run)).toBe(status);
    return run;
  }

  it("releases one shared queue slot and runner, resumes on another agent and pins both parent and child", async () => {
    const parent = await client.trigger<typeof review>("workflow.review", { value: 21 }, { idempotencyKey: "parent" });
    expect(parseRunId(parent.id).shardId).toBe(1);
    expect(await reach(parent.id, "waiting")).toMatchObject({
      workflow: true, queueName: "workflow", maxAttempts: 1,
      waitingFor: { kind: "event", name: "approved", timeoutMs: 86_400_000 },
    });

    // Same queue, same scheduler shard, same one-slot agent. A blocked parent would starve this run.
    const probe = await client.trigger("workflow.double", { value: 2 }, { idempotencyKey: "probe" });
    expect(parseRunId(probe.id).shardId).toBe(1);
    expect((await reach(probe.id, "succeeded")).output).toMatchObject({ json: { value: 4 } });
    expect((await client.getRun(parent.id)).status).toBe("waiting");

    await agent.stop();
    try {
      const next = await deploy(["tasks"]);
      expect(next.releaseId).not.toBe(originalRelease);
      await cp.restart();
      const sent = await client.sendEvent(parent.id, "approved", { reviewer: "Ava" }, { idempotencyKey: "approval" });
      expect(sent.accepted).toBe(true);
      await reach(parent.id, "queued");
    } finally {
      await startAgent();
    }

    const done = await client.waitForRun<TaskOutput<typeof review>>(parent.id, { maxWaitMs: 15_000 });
    if (!done.ok) throw new Error(JSON.stringify(done.error));
    const { firstAttempt, lastAttempt, reviewer, child, elapsed } = done.output;
    expect(firstAttempt).not.toBe(lastAttempt);
    expect(reviewer).toBe("Ava");
    expect(elapsed).toBeGreaterThanOrEqual(1_000);
    expect(child).toMatchObject({ releaseId: originalRelease, value: 42 });
    expect(parseRunId(child.runId).shardId).toBe(1);
    expect((await client.getRun(parent.id)).attemptCount).toBe(1);
    expect(await client.getRun(child.runId)).toMatchObject({
      status: "succeeded", releaseId: originalRelease, queueName: "workflow", parentRunId: parent.id,
    });
    const files = await fetch(cp.baseUrl + "/v1/runs/" + parent.id + "/artifacts", {
      headers: { authorization: "Bearer " + apiKey },
    });
    expect(await files.json()).toMatchObject({
      artifacts: [{ name: "request.txt", r2Key: expect.stringContaining("/attempts/" + firstAttempt + "/") }],
    });
  });

  it("buffers early signals, consumes each once in order and ignores a late notification", async () => {
    const { id } = await client.trigger("workflow.inbox", {});
    expect((await reach(id, "waiting")).waitingFor).toMatchObject({ name: "open" });
    const first = () => client.sendEvent(id, "review", "A", { idempotencyKey: "event-1" });
    const responses = await Promise.all([first(), first(), first()]);
    expect(responses.filter((r) => r.deduplicated)).toHaveLength(2);
    expect(responses.every((r) => r.accepted && r.status === "waiting")).toBe(true);
    await expect(client.sendEvent(id, "review", "changed", { idempotencyKey: "event-1" }))
      .rejects.toMatchObject({ status: 409 });
    await expect(client.sendEvent(id, "open", "A", { idempotencyKey: "event-1" }))
      .rejects.toMatchObject({ status: 409 });
    await client.sendEvent(id, "review", "B", { idempotencyKey: "event-2" });
    expect((await client.getRun(id)).waitingFor).toMatchObject({ name: "open" });
    await client.sendEvent(id, "open", null, { idempotencyKey: "gate" });
    expect((await reach(id, "succeeded")).output).toMatchObject({ json: ["A", "B"] });
    await expect(first()).resolves.toEqual({ accepted: true, deduplicated: true, status: "succeeded" });
    await expect(client.sendEvent(id, "review", "late", { idempotencyKey: "event-3" }))
      .resolves.toEqual({ accepted: false, deduplicated: false, status: "succeeded" });
    expect((await client.getRun(id)).output).toMatchObject({ json: ["A", "B"] });
  });

  it("fences two approval rounds by wait key and recovers after restarting workerd", async () => {
    const { id } = await client.trigger("workflow.publication", {});
    const pending = { kind: "event", approval: true, name: "publish", timeoutMs: 86_400_000 };
    const first = (await reach(id, "waiting")).waitingFor!;
    expect(first).toMatchObject(pending);
    const options = { idempotencyKey: "decision-1", waitKey: first.key };
    await expect(client.sendEvent(id, "publish", "yes", options)).rejects.toMatchObject({ status: 400 });
    expect((await client.getRun(id)).waitingFor).toEqual(first);
    await expect(client.sendEvent(id, "publish", true, options))
      .resolves.toMatchObject({ accepted: true, deduplicated: false });

    const second = (await reach(id, "waiting")).waitingFor!;
    expect(second).toMatchObject(pending);
    expect(second.key).not.toEqual(first.key);
    await agent.stop();
    try {
      await cp.restart();
    } finally {
      await startAgent();
    }
    expect((await client.getRun(id)).waitingFor).toEqual(second);
    await expect(client.sendEvent(id, "publish", true, options))
      .resolves.toEqual({ accepted: true, deduplicated: true, status: "waiting" });
    await expect(client.sendEvent(id, "publish", true, { ...options, idempotencyKey: "stale-request" }))
      .resolves.toEqual({ accepted: false, deduplicated: false, status: "waiting" });
    expect((await client.getRun(id)).waitingFor).toEqual(second);
    await client.sendEvent(id, "publish", false, { idempotencyKey: "decision-2", waitKey: second.key });
    expect(await reach(id, "succeeded")).toMatchObject({
      attemptCount: 1, output: { json: { first: true, second: false } },
    });
  });

  it("isolates nested workflow inboxes and updates the eventual run list across suspension", async () => {
    const { id } = await client.trigger("workflow.nested", {});
    const wait = (await reach(id, "waiting")).waitingFor;
    if (wait?.kind !== "child") throw new Error("Missing nested workflow wait");
    const child = await reach(wait.runId, "waiting");
    expect(child).toMatchObject({ parentRunId: id, waitingFor: { kind: "event", name: "open" } });
    const listed = async (status: RunStatus) =>
      (await client.listRuns({ taskId: "workflow.nested", status })).data.map((run) => run.id);
    await expect.poll(() => listed("waiting"), { timeout: 6_000 }).toContain(id);

    await client.sendEvent(id, "review", "parent", { idempotencyKey: "review" });
    expect((await client.getRun(id)).waitingFor).toEqual(wait);
    await client.sendEvent(wait.runId, "review", "child A", { idempotencyKey: "review" });
    await client.sendEvent(wait.runId, "review", "child B", { idempotencyKey: "review-2" });
    await client.sendEvent(wait.runId, "open", null, { idempotencyKey: "gate" });
    expect(await reach(id, "succeeded")).toMatchObject({
      attemptCount: 1, output: { json: { reviews: ["child A", "child B"], note: "parent" } },
    });
    await expect.poll(() => listed("succeeded"), { timeout: 6_000 }).toContain(id);
    expect(await listed("waiting")).not.toContain(id);
  });

  it("wakes the parent when its own waiting child is cancelled", async () => {
    const { id } = await client.trigger("workflow.nested", {});
    const wait = (await reach(id, "waiting")).waitingFor;
    if (wait?.kind !== "child") throw new Error("Missing nested workflow wait");
    await reach(wait.runId, "waiting");
    expect((await client.cancelRun(wait.runId)).status).toBe("cancelled");
    expect(await reach(id, "failed")).toMatchObject({
      attemptCount: 1,
      error: { code: "WORKFLOW_CHILD_FAILED", message: expect.stringContaining(wait.runId), retryable: false },
    });
  });

  it("keeps the workflow asleep on invalid or unauthorized requests and never revives a cancelled wait", async () => {
    const { id, publicAccessToken } = await client.trigger("workflow.inbox", {}, { issuePublicReadToken: {} });
    await reach(id, "waiting");
    const signal = async (token: string, body: object) => {
      const res = await fetch(cp.baseUrl + "/v1/runs/" + id + "/events", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return res.status;
    };
    const event = { name: "open", data: true, idempotencyKey: "gate" };
    expect(await signal(publicAccessToken!, event)).toBe(403);
    expect(await signal(otherKey, event)).toBe(404);
    expect(await signal(apiKey, { ...event, name: "" })).toBe(400);
    expect(await signal(apiKey, { ...event, idempotencyKey: undefined })).toBe(400);
    expect(await signal(apiKey, { ...event, data: undefined })).toBe(400);
    expect(await signal(apiKey, { ...event, data: "界".repeat(48 * 1024) })).toBe(413);
    expect((await client.getRun(id)).waitingFor).toMatchObject({ name: "open" });
    expect((await client.cancelRun(id)).status).toBe("cancelled");
    const late = await client.sendEvent(id, "open", true, { idempotencyKey: "gate" });
    expect(late).toMatchObject({ accepted: false, status: "cancelled" });
    expect((await client.getRun(id)).waitingFor).toBeUndefined();
  });

  it("rejects workflow signals for ordinary tasks", async () => {
    const { id } = await client.trigger("workflow.double", { value: 2 }, { delay: "1d" });
    await expect(client.sendEvent(id, "open", true, { idempotencyKey: "gate" })).rejects.toMatchObject({ status: 409 });
    expect((await client.getRun(id)).status).toBe("scheduled");
    await client.cancelRun(id);
  });

  it("resumes a managed workflow on the real alarm path and surfaces an event timeout", async () => {
    const { id } = await client.trigger("workflow.deadline", {}, { poolOverride: "cloudflare" });
    const waiting = await reach(id, "waiting");
    expect(waiting.waitingFor).toMatchObject({ kind: "event", name: "approval", timeoutMs: 1_000 });
    const failed = await reach(id, "failed");
    expect(failed.error).toMatchObject({ code: "WORKFLOW_EVENT_TIMEOUT", retryable: false });
    expect(failed.updatedAtMs - waiting.updatedAtMs).toBeGreaterThanOrEqual(1_000);
  });

  it("allows a workflow to handle its timeout without accepting an expired approval for the next wait", async () => {
    const { id } = await client.trigger("workflow.deadline", { retryApproval: true });
    const first = (await reach(id, "waiting")).waitingFor!;
    expect(first).toMatchObject({ kind: "event", name: "approval", timeoutMs: 1_000 });
    await expect.poll(async () => (await client.getRun(id)).waitingFor, { timeout: 8_000 })
      .toMatchObject({ kind: "event", name: "approval", approval: true });
    const second = (await client.getRun(id)).waitingFor!;
    expect(second.key).not.toBe(first.key);
    await expect(client.sendEvent(id, "approval", true, { waitKey: first.key, idempotencyKey: "expired" }))
      .resolves.toEqual({ accepted: false, deduplicated: false, status: "waiting" });
    await client.sendEvent(id, "approval", false, { waitKey: second.key, idempotencyKey: "current" });
    expect(await reach(id, "succeeded")).toMatchObject({ attemptCount: 1, output: { json: false } });
  });

  it("propagates a terminal child failure as a non-retryable workflow error", async () => {
    const { id } = await client.trigger("workflow.review", { value: -1 });
    await client.sendEvent(id, "approved", { reviewer: "Bo" }, { idempotencyKey: "approval" });
    expect((await reach(id, "failed")).error).toMatchObject({
      code: "WORKFLOW_CHILD_FAILED", message: expect.stringContaining("negative value"), retryable: false,
    });
  });

  it("preserves the real retry budget across sleepUntil, including a failed first wake-up", async () => {
    const until = Date.now() + 1_500;
    const { id } = await client.trigger<typeof timer>("workflow.timer", { until });
    const result = await client.waitForRun<TaskOutput<typeof timer>>(id, { maxWaitMs: 15_000 });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.output.first).not.toBe(result.output.last);
    expect(result.output.finished).toBeGreaterThanOrEqual(until);
    expect((await client.getRun(id)).attemptCount).toBe(2);
  });

  it("persists the exact deadline of a multi-day sleep and supports immediate cancellation", async () => {
    const until = Date.now() + 30 * 86_400_000;
    const { id } = await client.trigger<typeof timer>("workflow.timer", { until });
    expect((await reach(id, "waiting")).waitingFor).toMatchObject({ kind: "sleep", untilMs: until });
    expect((await client.cancelRun(id)).status).toBe("cancelled");
    expect((await client.getRun(id)).waitingFor).toBeUndefined();
  });
});
