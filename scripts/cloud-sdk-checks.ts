import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createTasksClient } from "@flaretask/sdk";
import { SelfHostedAgent } from "../apps/self-hosted-agent/src/index.js";
import { deployProjectRelease } from "../packages/cli/src/deployer.js";

const ORIGIN = process.env.CLOUD_TEST_URL ?? "";
const pool = "self-hosted:cloud-pool-1";
type Step = (name: string, test: () => Promise<string>) => Promise<void>;

// This test never reactivates an old, revoked credential. Only the digest of
// a one-use token reaches D1. The row is removed even on a failed assertion.
function catalog(sql: string) {
  const config = path.resolve("apps/control-plane/wrangler.cloud-test.jsonc");
  const target = JSON.parse(fs.readFileSync(config, "utf8"));
  const host = new URL(ORIGIN).hostname;
  assert.equal(host, process.env.CLOUD_TEST_CONFIRM_HOST);
  assert.match(host, /^tp-test-[a-z0-9-]+-control-plane\.[a-z0-9-]+\.workers\.dev$/);
  assert.equal(target.name, host.split(".")[0]);
  assert.match(process.env.CLOUDFLARE_ACCOUNT_ID ?? "", /^[a-f0-9]{32}$/);
  if (target.account_id) assert.equal(target.account_id, process.env.CLOUDFLARE_ACCOUNT_ID);
  const db = target.d1_databases[0];
  assert.match(db.database_id, /^[a-f0-9-]{36}$/);
  assert.equal(db.database_id, process.env.CLOUD_TEST_DATABASE_ID);
  assert.equal(db.database_name, target.name.replace(/-control-plane$/, "-catalog"));
  const result = execFileSync(
    process.execPath,
    [
      path.resolve("node_modules/wrangler/bin/wrangler.js"),
      "d1",
      "execute",
      db.database_name,
      "--config",
      config,
      "--remote",
      "--json",
      "--command",
      sql,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_HIDE_BANNER: "true",
      },
    },
  );
  assert.equal(JSON.parse(result)[0].success, true);
}

export async function runAgentChecks(
  apiUrl: string,
  apiKey: string,
  invoiceRelease: string,
  step: Step,
) {
  assert.equal(apiUrl, ORIGIN);
  const runnerId = "flare_probe_" + randomUUID().replaceAll("-", "");
  const runnerToken = randomUUID();
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(runnerToken).digest("hex");
  const agent = new SelfHostedAgent({
    poolWsUrl: apiUrl.replace("https:", "wss:") + "/v1/pools/" + encodeURIComponent(pool) + "/connect",
    controlPlaneHttpUrl: apiUrl,
    runnerId,
    runnerToken,
    totalSlots: 2,
    capabilities: [],
    executionMode: "process",
  });
  const client = createTasksClient({ apiUrl, apiKey });
  const call = async (route: string, method = "GET", data?: unknown) => {
    const res = await fetch(apiUrl + "/v1/" + route, {
      method,
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!res.ok) throw Error(route + " HTTP " + res.status + ": " + (await res.text()));
    return res.json() as Promise<any>;
  };
  const wait = { maxWaitMs: 85_000, pollTimeoutSec: 6 };
  const pending = new Set<string>();
  const tag = "sdk-" + randomUUID();
  let secretCreated = false;
  let switched = false;
  catalog(`INSERT INTO runners (runner_id,pool_id,tenant_id,runner_kind,token_hash,arch,capabilities_json,status,created_at_ms)
    VALUES ('${runnerId}','${pool}','tenant_cloud_test','self-hosted','${hash}','linux/amd64','[]','active',${Date.now()})`);
  try {
    await agent.start();
    await step("CLOUD-4: authenticated self-hosted WSS execution", async () => {
      const result = await client.triggerAndWait(
        "invoice.generate",
        {
          orderId: "SH-CLOUD-1",
          customerId: "cust_sh",
          subtotalCents: 6000,
          taxRate: 0.08,
        },
        { poolOverride: pool, ...wait },
      );
      if (!result.ok) throw Error(JSON.stringify(result.error));
      assert.equal((result.output as { totalCents: number }).totalCents, 6480);
      return result.runId + " totalCents=6480";
    });
    await step("SDK-1: project config, external dependency, Asia/Shanghai cron", async () => {
      assert.equal((await call("releases")).defaultReleaseId, invoiceRelease);
      const result = await deployProjectRelease({
        projectRoot: path.resolve("scripts/fixtures/cloud-sdk"),
        projectId: "proj_cloud_demo",
        environment: "staging",
        apiUrl,
        apiKey,
        setAsDefault: false,
      });
      assert.equal(result.taskCount, 7);
      const hb = result.manifest.tasks.find((t) => t.id === "sdk.heartbeat")!;
      assert.equal(hb.leaseDurationSec, 15);
      assert.equal(hb.retry.disconnectGraceSec, 0);
      switched = true;
      await call("releases/" + result.releaseId + "/rollback", "POST");
      const cron = (await call("schedules")).schedules.find((s: any) => s.task_id === "sdk.cron");
      assert.equal(cron.timezone, "Asia/Shanghai");
      assert.equal(cron.enabled, 1);
      assert.equal(new Date(cron.next_fire_ms).toISOString().slice(11, 16), "19:17");
      return result.releaseId + " next=" + new Date(cron.next_fire_ms).toISOString();
    });
    await step("SDK-2: managed → agent → managed, Zod defaults and scoped secrets", async () => {
      assert.ok(!(await call("secrets")).secrets.some((s: any) => s.name === "SDK_PROBE_SECRET"));
      await call("secrets/SDK_PROBE_SECRET", "PUT", { value: randomUUID(), allowedPools: [pool] });
      secretCreated = true;
      const result = await client.triggerAndWait("sdk.root", {}, wait);
      if (!result.ok) throw Error(JSON.stringify(result.error));
      const o = result.output as any;
      assert.equal(o.rootId, result.runId);
      assert.deepEqual(
        [o.doubled, o.rootSecret, o.middleSecret, o.leafSecret],
        [42, false, true, false],
      );
      const [mid, leaf] = await Promise.all([client.getRun(o.middleId), client.getRun(o.leafId)]);
      assert.deepEqual(
        [mid.pool, leaf.pool, mid.parentRunId, leaf.parentRunId],
        [pool, "cloudflare", o.rootId, o.middleId],
      );
      return [o.rootId, o.middleId, o.leafId].join(" → ");
    });
    await step("SDK-3: delay, idempotency expiry, tags, indexed pagination and cancel", async () => {
      const delayed = async () => {
        const r = await client.trigger(
          "sdk.serial",
          {},
          { delay: "2h", tags: [tag], idempotencyKey: tag, idempotencyKeyTTL: "5s" },
        );
        pending.add(r.runId);
        return r;
      };
      const first = await delayed();
      const same = await delayed();
      assert.equal(same.runId, first.runId);
      assert.ok(same.deduplicated);
      await new Promise((r) => setTimeout(r, 5300));
      const next = await delayed();
      assert.notEqual(next.runId, first.runId);
      const end = Date.now() + 25_000;
      for (;;) {
        const rows = [];
        for await (const row of client.listRuns({ status: ["DELAYED"], tag, pageSize: 1, limit: 2 }))
          rows.push(row);
        if (rows.length === 2) {
          assert.deepEqual(
            rows.map((r) => r.runId),
            [first.runId, next.runId],
          );
          assert.ok(
            rows.every(
              (r) =>
                r.queueName === "sdk-serial" &&
                r.tags.includes(tag) &&
                r.delayedUntil!.getTime() > Date.now(),
            ),
          );
          break;
        }
        if (Date.now() > end) throw Error("Timed out waiting for both delayed runs in D1");
        await new Promise((r) => setTimeout(r, 800));
      }
      for (const id of pending) {
        await client.cancelRun(id);
        assert.equal((await client.getRun(id)).status, "cancelled");
        pending.delete(id);
      }
      return "two distinct delayed runs, both cancelled";
    });
    await step("SDK-4: named queue, concurrency 1", async () => {
      const output = await Promise.all(
        [1, 2].map(async () => {
          const r = await client.triggerAndWait("sdk.serial", {}, wait);
          if (!r.ok) throw Error(JSON.stringify(r.error));
          return r.output as { startMs: number; endMs: number };
        }),
      );
      output.sort((a, b) => a.startMs - b.startMs);
      assert.ok(output[1]!.startMs >= output[0]!.endMs);
      return "no overlap";
    });
    await step("SDK-5: non-retryable abort, lifecycle hooks and schema validation", async () => {
      for (const [task, body] of [
        ["sdk.abort", {}],
        ["sdk.serial", { waitMs: -1 }],
      ] as const) {
        const r = await client.triggerAndWait(task, body, wait);
        assert.ok(!r.ok);
        assert.equal(r.error.retryable, false);
        assert.equal((await client.getRun(r.id)).attemptCount, 1);
        if (task === "sdk.abort") {
          assert.match(r.error.message, /sdk-probe-abort/);
          const log = JSON.stringify((await call("runs/" + r.id + "/logs")).entries);
          assert.match(log, /sdk-probe-start/);
          assert.match(log, /sdk-probe-failure/);
        }
      }
      return "two expected failures, one attempt each";
    });
    await step("SDK-6: managed heartbeat across original 15s lease", async () => {
      const r = await client.triggerAndWait("sdk.heartbeat", {}, wait);
      if (!r.ok) throw Error(JSON.stringify(r.error));
      const o = r.output as { attemptNumber: number; startMs: number; endMs: number };
      assert.equal(o.attemptNumber, 1);
      assert.ok(o.endMs - o.startMs >= 23_900);
      return r.runId + " duration=" + (o.endMs - o.startMs) + "ms";
    });
    await step("SDK-7: revoke live agent and reject reconnect", async () => {
      const result = await call(
        "pools/" + encodeURIComponent(pool) + "/runners/" + runnerId + "/revoke",
        "POST",
      );
      assert.equal(result.kickedSockets, 1);
      await assert.rejects(agent.start(), /WS connect failed/);
      return "kicked=1, credential rejected";
    });
  } finally {
    try {
      await agent.stop();
      for (const id of pending) await client.cancelRun(id);
    } finally {
      try {
        if (secretCreated) await call("secrets/SDK_PROBE_SECRET", "DELETE");
      } finally {
        try {
          if (switched) {
            await call("releases/" + invoiceRelease + "/rollback", "POST");
            assert.equal((await call("releases")).defaultReleaseId, invoiceRelease);
            const active = (await call("schedules")).schedules.filter((s: any) => s.enabled);
            assert.deepEqual(
              active.map((s: any) => s.task_id),
              ["invoice.daily-reconcile"],
            );
            console.log("Restored staging invoice release and schedule.");
          }
        } finally {
          catalog(
            `DELETE FROM runners WHERE runner_id='${runnerId}' AND token_hash='${hash}' AND pool_id='${pool}'`,
          );
        }
      }
    }
  }
}
