/**
 * Run from the repository root with node --import tsx scripts/workflow-cloud-probe.ts
 * Set FT_LIVE_URL and FT_LIVE_KEY for the disposable scheduler Worker,
 * FT_LIVE_PROJECT=proj_workflow and FT_LIVE_ENV=staging. Use a single-slot
 * self-hosted:workflow runner or set FT_LIVE_MANAGED=1 for Cloudflare.
 * Run modes sequentially. The probe switches the default release, then sets
 * it back to the full fixture. Remote artifacts stay until the sandbox is removed.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isTerminalRunStatus, parseRunId, selectShard, type RunDetail, type RunStatus } from "@flaretask/protocol";
import { createTasksClient, TaskApiError, type TaskOutput } from "@flaretask/sdk";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";
import type { review, timer } from "../tests/fixtures/workflow/flows/review.js";

let stage = "validate FT_LIVE_URL, FT_LIVE_KEY, FT_LIVE_PROJECT, FT_LIVE_ENV and optional FT_LIVE_MANAGED";
let status: RunStatus | undefined;
let http: number | undefined;
const start = Date.now();
function passed(label: string) {
  console.log("PASS", label, Math.round((Date.now() - start) / 1000) + "s");
}

async function main() {
  const { FT_LIVE_URL: apiUrl, FT_LIVE_KEY: apiKey, FT_LIVE_PROJECT: projectId,
    FT_LIVE_ENV: environment, FT_LIVE_MANAGED: managed } = process.env;
  // Do not pass the control-plane credential on to the builder's smoke subprocess.
  delete process.env.FT_LIVE_KEY;
  assert.ok(apiUrl && /^https:\/\/ft-sched-test-[a-f0-9]{10}\.[a-z0-9-]+\.workers\.dev$/.test(apiUrl));
  assert.equal(new URL(apiUrl).hostname, process.env.FT_LIVE_CONFIRM_HOST, "Confirm the disposable host with FT_LIVE_CONFIRM_HOST");
  assert.equal(new URL(apiUrl).origin, apiUrl);
  assert.ok(apiKey && apiKey.trim());
  assert.equal(projectId, "proj_workflow");
  assert.equal(environment, "staging");
  assert.ok(managed === undefined || managed === "0" || managed === "1");
  const scope = { projectId, environment };
  const pool = managed === "1" ? "cloudflare" : "self-hosted:workflow";
  let serverTime: number | undefined;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.ok(url.origin === apiUrl && !url.username && !url.password && url.pathname.startsWith("/v1/"));
    const timeout = AbortSignal.timeout(60_000);
    http = undefined;
    const res = await fetch(input, { ...init, redirect: "error",
      signal: init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout });
    http = res.status;
    const date = Date.parse(res.headers.get("date") ?? "");
    if (Number.isFinite(date)) serverTime = date;
    return res;
  };
  const api = async <T = { defaultReleaseId: string }>(route: string, method = "GET"): Promise<T> => {
    const res = await fetchImpl(apiUrl + "/v1/" + route, { method, headers: { authorization: "Bearer " + apiKey } });
    assert.ok(res.ok);
    return res.json() as Promise<T>;
  };
  const nonce = randomUUID();
  const key = (name: string) => nonce + "-" + name;
  const local = path.resolve(".local-data");
  fs.mkdirSync(local, { recursive: true });
  const temp = fs.mkdtempSync(path.join(local, "ft-live-"));
  const projectRoot = path.join(temp, "fixture");
  const clientOpts = { apiUrl, apiKey, fetchImpl };
  let restore: string | undefined;
  async function setDefault(releaseId: string) {
    const res = await api("releases/" + encodeURIComponent(releaseId) + "/rollback", "POST");
    assert.equal(res.defaultReleaseId, releaseId);
  }
  async function deploy(dirs: string[]) {
    const release = await deployProjectRelease({
      ...clientOpts, projectRoot, dirs, outDir: path.join(temp, "build-" + dirs.join("-")),
      ...scope, setAsDefault: true,
    });
    assert.match(release.releaseId, /^rel_[a-z0-9]{19}$/);
    assert.equal(release.manifest.projectId, projectId);
    assert.equal(release.manifest.environment, environment);
    console.log("RELEASE", dirs.join("+"), release.releaseId);
    // The CLI short-circuits on cache hits. Make the default explicit in that case.
    if (release.reusedExisting) await setDefault(release.releaseId);
    assert.equal((await api("releases")).defaultReleaseId, release.releaseId);
    for (const task of release.manifest.tasks) {
      assert.equal(task.pool, pool);
      assert.equal(task.queueName, "workflow");
      assert.equal(task.queueConcurrencyLimit, 1);
    }
    return release;
  }

  try {
    stage = "stage fixture";
    for (const filename of ["tasks/double.ts", "flows/review.ts"]) {
      const source = fs.readFileSync(path.resolve("tests/fixtures/workflow", filename), "utf8");
      const target = path.join(projectRoot, filename);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (filename === "tasks/double.ts") assert.ok(source.includes('"self-hosted:workflow"'));
      fs.writeFileSync(target, source.replace('"self-hosted:workflow"', JSON.stringify(pool)));
    }
    stage = "publish complete fixture";
    const original = await deploy(["tasks", "flows"]);
    assert.deepEqual(original.manifest.tasks.filter(t => t.workflow).map(t => t.id).sort(), [
      "workflow.deadline", "workflow.inbox", "workflow.nested", "workflow.publication", "workflow.review", "workflow.timer",
    ]);
    passed("fixture / " + pool);
    const client = createTasksClient({ ...clientOpts, preferredReleaseId: original.releaseId, defaultReleaseMode: "strict" });
    const seen = new Set<string>();
    async function reach(id: string, expected: RunStatus, release = original.releaseId) {
      parseRunId(id);
      if (!seen.has(id)) {
        console.log("RUN", stage, id);
        seen.add(id);
      }
      const deadline = Date.now() + 150_000;
      let interval = 200;
      for (;;) {
        const run = await client.getRun(id);
        status = run.status;
        assert.equal(run.projectId, projectId);
        assert.equal(run.environment, environment);
        assert.equal(run.releaseId, release);
        assert.equal(run.pool, pool);
        assert.equal(run.queueName, "workflow");
        if (status === expected) return run;
        assert.ok(!isTerminalRunStatus(status) && Date.now() < deadline);
        await delay(interval);
        interval = Math.min(1800, interval + 150);
      }
    }
    function output<T>(run: RunDetail) {
      assert.ok(run.output?.kind === "inline");
      return run.output.json as T;
    }
    async function eventWait(id: string, name: string) {
      const run = await reach(id, "waiting");
      assert.equal(run.workflow, true);
      assert.equal(run.maxAttempts, 1);
      assert.ok(run.waitingFor?.kind === "event" && run.waitingFor.name === name);
      return run.waitingFor;
    }

    stage = "suspend review";
    const parentKey = key("review");
    const parent = await client.trigger("workflow.review", { value: 21 }, { idempotencyKey: parentKey });
    assert.equal(parent.deduplicated, false);
    const approval = await eventWait(parent.id, "approved");
    assert.equal(approval.timeoutMs, 86_400_000);
    passed("suspended review");
    stage = "switch default release";
    restore = original.releaseId;
    const next = await deploy(["tasks"]);
    assert.notEqual(next.releaseId, original.releaseId);
    assert.deepEqual(next.manifest.tasks.map(t => t.id), ["workflow.double"]);
    stage = "same-shard probe while review waits";
    // Match the deployment's usual 1..8 shard counts without assuming a particular shard ID.
    const target = selectShard(parentKey, 840); // 840 is divisible by every integer from 1 to 8.
    let i = 0;
    while (selectShard(key("probe-" + i), 840) !== target) {
      i++;
      assert.ok(i < 100_000);
    }
    const probe = await client.trigger("workflow.double", { value: 2 }, {
      releaseMode: "latest", idempotencyKey: key("probe-" + i),
    });
    assert.equal(probe.releaseId, next.releaseId);
    const shard = parseRunId(parent.id).shardId;
    assert.equal(parseRunId(probe.id).shardId, shard);
    const probeRun = await reach(probe.id, "succeeded", next.releaseId);
    assert.equal(output<{ value: number }>(probeRun).value, 4);
    assert.deepEqual((await client.getRun(parent.id)).waitingFor, approval);
    passed("single-slot queue released / new default executed");

    stage = "approve, run pinned child and wake after sleep";
    const signal = await client.sendEvent(parent.id, "approved", { reviewer: "Ava" }, { idempotencyKey: key("approved") });
    assert.ok(signal.accepted && !signal.deduplicated);
    const done = await reach(parent.id, "succeeded");
    assert.equal(done.attemptCount, 1);
    const result = output<TaskOutput<typeof review>>(done);
    assert.ok(result.firstAttempt && result.lastAttempt && result.firstAttempt !== result.lastAttempt);
    assert.equal(result.reviewer, "Ava");
    assert.ok(result.elapsed >= 1000);
    assert.equal(result.child.value, 42);
    assert.equal(result.child.releaseId, original.releaseId);
    assert.equal(parseRunId(result.child.runId).shardId, shard);
    stage = "verify child release and parent link";
    const child = await reach(result.child.runId, "succeeded");
    assert.equal(child.parentRunId, parent.id);
    assert.equal(child.taskId, "workflow.double");
    stage = "verify artifact from first attempt";
    const files = await api<{ artifacts: { name: string; r2Key: string }[] }>(
      "runs/" + encodeURIComponent(parent.id) + "/artifacts"
    );
    assert.equal(files.artifacts.length, 1);
    const [artifact] = files.artifacts;
    assert.ok(artifact);
    assert.equal(artifact.name, "request.txt");
    assert.ok(artifact.r2Key.includes("/attempts/" + result.firstAttempt + "/"));
    await setDefault(original.releaseId);
    restore = undefined;
    passed("pinned parent + child / 42 / durable sleep / original artifact");

    // Use a server timestamp to avoid local clock skew. Exercise other workflows
    // while this timer is suspended on the same single-slot queue.
    stage = "suspend until a future deadline";
    const until = (serverTime ?? done.updatedAtMs) + 30_000;
    const sleep = await client.trigger("workflow.timer", { until }, { idempotencyKey: key("timer") });
    const asleep = await reach(sleep.id, "waiting");
    assert.equal(asleep.maxAttempts, 2);
    assert.ok(asleep.waitingFor?.kind === "sleep" && asleep.waitingFor.untilMs === until);
    passed("sleepUntil suspended");

    stage = "buffer and deduplicate concurrent events";
    const inbox = await client.trigger("workflow.inbox", {}, { idempotencyKey: key("inbox") });
    const gate = await eventWait(inbox.id, "open");
    const first = () => client.sendEvent(inbox.id, "review", "A", { idempotencyKey: key("event-1") });
    const responses = await Promise.all([first(), first(), first()]);
    assert.equal(responses.filter(r => r.deduplicated).length, 2);
    assert.ok(responses.every(r => r.accepted && r.status === "waiting"));
    await assert.rejects(client.sendEvent(inbox.id, "review", "changed", { idempotencyKey: key("event-1") }), { status: 409 });
    await client.sendEvent(inbox.id, "review", "B", { idempotencyKey: key("event-2") });
    assert.deepEqual((await client.getRun(inbox.id)).waitingFor, gate);
    await client.sendEvent(inbox.id, "open", null, { idempotencyKey: key("gate") });
    assert.deepEqual(output(await reach(inbox.id, "succeeded")), ["A", "B"]);
    assert.deepEqual(await first(), { accepted: true, deduplicated: true, status: "succeeded" });
    const late = await client.sendEvent(inbox.id, "review", "late", { idempotencyKey: key("event-3") });
    assert.deepEqual(late, { accepted: false, deduplicated: false, status: "succeeded" });
    passed("concurrent deduplication / conflict / FIFO / late delivery");

    stage = "fence approval rounds";
    const publication = await client.trigger("workflow.publication", {}, { idempotencyKey: key("publish") });
    const round1 = await eventWait(publication.id, "publish");
    assert.equal(round1.approval, true);
    const decision = { idempotencyKey: key("decision-1"), waitKey: round1.key };
    await assert.rejects(client.sendEvent(publication.id, "publish", "yes", decision), { status: 400 });
    assert.ok((await client.sendEvent(publication.id, "publish", true, decision)).accepted);
    const round2 = await eventWait(publication.id, "publish");
    assert.equal(round2.approval, true);
    assert.notEqual(round2.key, round1.key);
    assert.deepEqual(await client.sendEvent(publication.id, "publish", true, decision),
      { accepted: true, deduplicated: true, status: "waiting" });
    const stale = await client.sendEvent(publication.id, "publish", true, { ...decision, idempotencyKey: key("stale") });
    assert.deepEqual(stale, { accepted: false, deduplicated: false, status: "waiting" });
    assert.deepEqual((await client.getRun(publication.id)).waitingFor, round2);
    await client.sendEvent(publication.id, "publish", false, { waitKey: round2.key, idempotencyKey: key("decision-2") });
    assert.deepEqual(output(await reach(publication.id, "succeeded")), { first: true, second: false });
    passed("two distinct approval rounds");

    stage = "cancel suspended child and wake parent";
    const nested = await client.trigger("workflow.nested", {}, { idempotencyKey: key("nested") });
    const wait = (await reach(nested.id, "waiting")).waitingFor;
    assert.ok(wait?.kind === "child");
    stage = "cancel child waiting for open";
    await eventWait(wait.runId, "open");
    assert.equal((await client.cancelRun(wait.runId)).status, "cancelled");
    const ignored = await client.sendEvent(wait.runId, "open", true, { idempotencyKey: key("cancelled") });
    assert.deepEqual(ignored, { accepted: false, deduplicated: false, status: "cancelled" });
    assert.equal((await reach(wait.runId, "cancelled")).waitingFor, undefined);
    const failure = await reach(nested.id, "failed");
    assert.equal(failure.attemptCount, 1);
    assert.equal(failure.error?.code, "WORKFLOW_CHILD_FAILED");
    assert.equal(failure.error.retryable, false);
    passed("child cancellation / late event ignored / parent failure");

    stage = "one-second event timeout";
    const timeout = await client.trigger("workflow.deadline", {}, { idempotencyKey: key("deadline") });
    // A one-second waiting state can pass between two remote observations.
    const expired = await reach(timeout.id, "failed");
    assert.equal(expired.error?.code, "WORKFLOW_EVENT_TIMEOUT");
    assert.equal(expired.error.retryable, false);
    assert.equal(expired.attemptCount, 1);
    assert.ok(expired.updatedAtMs - expired.createdAtMs >= 1000);
    passed("alarm timeout");

    stage = "retry after the first wake-up fails";
    const awake = await reach(sleep.id, "succeeded");
    assert.equal(awake.attemptCount, 2);
    const resumed = output<TaskOutput<typeof timer>>(awake);
    assert.ok(resumed.first && resumed.last && resumed.first !== resumed.last);
    assert.ok(resumed.finished >= until);
    assert.equal((await api("releases")).defaultReleaseId, original.releaseId);
    passed("sleepUntil resumed / planned failure / retry succeeded / fixture restored");
  } finally {
    if (restore) {
      const lastHttp = http;
      try {
        await setDefault(restore);
      } catch {
        console.error("Unable to restore the full fixture release");
      }
      http = lastHttp;
    }
    assert.equal(path.dirname(temp), local);
    assert.ok(/^ft-live-[a-zA-Z0-9]{6}$/.test(path.basename(temp)));
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((err: unknown) => {
  // Do not print raw HTTP bodies, assertion diffs, headers, URLs or exception stacks.
  const code = err instanceof TaskApiError ? err.status : http;
  console.error("FAIL", stage, "http", code ?? "-", "last run status", status ?? "-");
  process.exitCode = 1;
});
