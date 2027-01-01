import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";

// Operate on real workerd SQLite, with controllable delivery failures and no real timers.
let mf: Miniflare;
beforeAll(async () => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { SchedulerDO } from "./apps/control-plane/src/do/scheduler-do.ts";
        export class Fixture {
          constructor(ctx) { this.ctx = ctx; }
          async fetch(req) {
            const sql = this.ctx.storage.sql;
            const scenario = new URL(req.url).pathname;
            let dropped = true;
            const sent = [];
            const env = {
              JWT_SIGNING_SECRET: "local-scheduler-storage-only",
              EVENTS_QUEUE: { async send(msg) {
                if (dropped) throw Error("temporary queue outage");
                sent.push(msg.eventId);
              } },
            };
            const background = [];
            const scheduler = new SchedulerDO({
              waitUntil: p => { background.push(p); this.ctx.waitUntil(p); },
              storage: {
                sql, setAlarm: async () => {}, getAlarm: async () => null,
                transactionSync: fn => this.ctx.storage.transactionSync(fn),
              },
            }, env);
            const post = async (path, data) => {
              const response = await scheduler.fetch(new Request("https://local/" + path, {
                method: "POST", body: JSON.stringify(data),
              }));
              if (!response.ok) throw Error(await response.text());
              return response.json();
            };
            const input = {
              tenantId: "test", projectId: "project", environment: "local", shardId: 0, taskId: "task",
              releaseId: "rel", releaseReady: false, pool: "dev:local", runtimeProfile: "node22-slim",
              concurrencyKey: null, idempotencyKey: "one", idempotencyKeyTtlSec: 30 * 86400,
              inputHash: "abc", inputRef: {kind: "inline", json: 1, sizeBytes: 1}, maxAttempts: 1,
              timeoutSec: 60, leaseDurationSec: 30, disconnectGraceSec: 0, releaseWaitTimeoutSec: 60,
              scheduledForMs: Date.now() + 3600000, primaryRegion: "enam",
            };
            const { runId } = await post("enqueue", { ...input, workflow: scenario === "/late" });
            if (scenario.startsWith("/managed-")) {
              sql.exec("UPDATE runs SET pool='cloudflare', status='queued', scheduled_for_ms=NULL, next_wakeup_at_ms=0");
              if (scenario === "/managed-start-retry" || scenario === "/managed-image-missing") {
                sql.exec("UPDATE runs SET max_attempts=2");
              }
              env.MANAGED_CONTAINER_ROUTE = "durable_object";
              const reserved = [], settled = [];
              let executions = 0;
              env.MANAGED_CAPACITY_DO = { getByName: key => ({
                async fetch(url, { body }) {
                  if (key !== "application") throw Error("Wrong capacity scope");
                  if (new URL(url).pathname === "/settle") {
                    settled.push(JSON.parse(body));
                    if (scenario === "/managed-lost-receipt") throw Error("receipt unavailable");
                    return new Response(null, { status: 204 });
                  }
                  reserved.push(body);
                  if (reserved.length === 1) return new Response(null, { status: 429 });
                  if (scenario === "/managed-expired") return Response.json({ startByMs: Date.now() - 1, reservationId: "id" });
                  if (scenario === "/managed-old") return Response.json({ startByMs: Date.now() + 45000 });
                  if (scenario === "/managed-cancelled") await post("cancel", { runId });
                  return Response.json({ startByMs: Date.now() + 45000, reservationId: "id" });
                }
              }) };
              env.MANAGED_INSTANCE_DO = {
                idFromName: name => name,
                get: name => ({
                  async fetch(url, { body }) {
                    if (new URL(url).pathname === "/cancel") {
                      return Response.json({ terminated: scenario === "/managed-stop-yes" });
                    }
                    const { startByMs, executePayload } = JSON.parse(body);
                    if (!startByMs || name !== reserved[1]) throw Error("Missing reservation");
                    executions++;
                    if (scenario.startsWith("/managed-stop-") || ["/managed-ready", "/managed-old", "/managed-lost-receipt"].includes(scenario)) {
                      return Response.json({ accepted: true }, { status: 202 });
                    }
                    if (scenario === "/managed-image-missing") {
                      return Response.json({ accepted: false, reason: "CONTAINER_IMAGE_NOT_FOUND" }, { status: 503 });
                    }
                    if (scenario.startsWith("/managed-start-")) {
                      if (scenario === "/managed-start-late") {
                        await post("ack", { runId, attemptId: executePayload.attemptId, leaseId: executePayload.leaseId });
                      }
                      return Response.json({ accepted: false, reason: "CONTAINER_START_FAILED" }, { status: 503 });
                    }
                    const reason = scenario === "/managed-image" ? "CONTAINER_IMAGE_NOT_CONFIGURED"
                      : scenario === "/managed-timeout" ? "CONTAINER_START_DEADLINE_EXCEEDED" : "attempt_lease_mismatch";
                    return Response.json({ accepted: false, reason }, { status: scenario === "/managed-image" ? 503 : 409 });
                  }
                })
              };
              const read = () => sql.exec("SELECT status, attempt_count, next_wakeup_at_ms, error_json FROM runs").one();
              await scheduler.alarm();
              const queued = read();
              sql.exec("UPDATE runs SET next_wakeup_at_ms=0");
              await scheduler.alarm();
              if (scenario.startsWith("/managed-stop-")) {
                await post("cancel", { runId });
                await Promise.all(background);
              }
              return Response.json({ queued, result: read(), reserved, settled, executions });
            }
            if (scenario === "/late") {
              // Own the clock and grant manually so no runner can race this fixture.
              sql.exec("UPDATE runs SET status='queued', scheduled_for_ms=NULL WHERE run_id=?", runId);
              const start = async () => {
                const { executePayload } = await post("grant-lease", {
                  runId, runnerKind: "dev", runnerId: "local", slotId: "slot",
                });
                const { attemptId, leaseId, workflowResumes } = executePayload;
                const ids = { runId, attemptId, leaseId };
                await post("ack", ids);
                return { ids, workflowResumes };
              };
              const wait = { kind: "event", key: "0:event", name: "payment", timeoutMs: 60000 };
              await post("complete", { ...(await start()).ids, ok: true, suspend: wait });
              // The deadline passed, but the alarm has yet to run.
              sql.exec("UPDATE runs SET next_wakeup_at_ms=? WHERE run_id=?", Date.now()-1, runId);
              const event = { name: "payment", data: "late", idempotencyKey: "delayed" };
              const late = await post("workflow-event", { runId, event });
              const next = await start();
              const second = await post("complete", {
                ...next.ids, ok: true, suspend: { ...wait, key: "1:event" },
              });
              const duplicate = await post("workflow-event", { runId, event });
              await post("workflow-event", { runId, event: { ...event, data: "new", idempotencyKey: "new" } });
              const last = await start();
              await post("complete", { ...last.ids, ok: true });
              // Once retention and delivery allow it, remove all history and receipts.
              dropped = false;
              sql.exec("UPDATE runs SET updated_at_ms=0");
              sql.exec("UPDATE idempotency_keys SET expires_at_ms=0");
              sql.exec("UPDATE outbox_events SET next_retry_at_ms=0");
              await scheduler.alarm();
              const remaining = ["runs", "attempts", "workflow_events", "workflow_waits"].map(table =>
                sql.exec("SELECT COUNT(*) AS n FROM " + table).one().n);
              return Response.json({ late, second, duplicate, history: last.workflowResumes, remaining });
            }
            if (scenario === "/batch") {
              // Seed 500 peers alongside the original waiting run without dispatching any work.
              const fields = sql.exec("PRAGMA table_info(runs)").toArray().map(r => r.name);
              const select = fields.map(f => f === "run_id" ? "'copy-' || n" : f).join(",");
              sql.exec("WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<500)" +
                " INSERT INTO runs SELECT " + select + " FROM runs,seq WHERE run_id=?", runId);
              const pages = [];
              let result;
              do {
                result = await post("release-ready", { releaseId: "rel", ready: true });
                pages.push(result.updated);
              } while (result.hasMore && pages.length < 20);
              const count = sql.exec("SELECT COUNT(*) AS n FROM runs WHERE status='scheduled'").one().n;
              return Response.json({ count, pages });
            }

            await post("cancel", { runId });
            const stale = Date.now() - 8 * 86400000;
            sql.exec("UPDATE runs SET created_at_ms=?, updated_at_ms=?", stale, stale);
            sql.exec("INSERT INTO steps VALUES (?, 'one', '{}', ?)", runId, stale);
            sql.exec("UPDATE outbox_events SET next_retry_at_ms=0");
            await scheduler.alarm();
            const pending = sql.exec("SELECT event_id, attempts FROM outbox_events WHERE delivered_at_ms IS NULL").toArray();
            const stillPresent = sql.exec("SELECT COUNT(*) AS n FROM runs").one().n;
            dropped = false;
            sql.exec("UPDATE outbox_events SET next_retry_at_ms=0");
            await scheduler.alarm();
            if (scenario === "/ttl") {
              const result = await post("enqueue", input);
              return Response.json({ ...result, same: result.runId === runId });
            }
            await scheduler.alarm();
            sql.exec("UPDATE idempotency_keys SET expires_at_ms=0");
            await scheduler.alarm();
            const remaining = ["runs", "idempotency_keys", "steps", "outbox_events"].map(table =>
              sql.exec("SELECT COUNT(*) AS n FROM " + table).one().n);
            return Response.json({ stillPresent, pending, sent, remaining });
          }
        }
        export default {
          fetch(req, env) { return env.FIXTURE.getByName(new URL(req.url).pathname).fetch(req); }
        };
      `,
    },
    bundle: true, write: false, platform: "neutral", format: "esm", mainFields: ["module", "main"],
  });
  mf = new Miniflare({ host: "127.0.0.1", port: 0, workers: [{
    config: {
      name: "storage-tests", compatibilityDate: "2026-12-29",
      manifest: { mainModule: "fixture.mjs", modules: {
        "fixture.mjs": { type: "esm", contents: bundle.outputFiles[0]!.text },
      } },
      exports: { Fixture: { type: "durable-object", storage: "sqlite" } },
      env: { FIXTURE: { type: "durable-object", worker: "storage-tests", exportName: "Fixture" } },
    },
  }] });
});
afterAll(async () => { await mf?.dispose(); });

async function scenario(name: string) {
  const res = await fetch(new URL(name, await mf.ready));
  const text = await res.text();
  expect(res.status, text.slice(0, 300)).toBe(200);
  return JSON.parse(text);
}

it("records a late delivery before alarm processing and purges receipts only after retention", async () => {
  const result = await scenario("/late");
  expect(result.late).toEqual({ accepted: false, deduplicated: false, status: "queued" });
  expect(result.second.status).toBe("waiting");
  expect(result.duplicate).toEqual({ accepted: false, deduplicated: true, status: "waiting" });
  expect(result.history["0:event"].outcome).toBe("timeout");
  expect(result.history["1:event"]).toMatchObject({ outcome: "ready", data: "new" });
  expect(result.remaining).toEqual([0, 0, 0, 0]);
});

it("drains more than 500 waiting runs in bounded release notification pages", async () => {
  const result = await scenario("/batch");
  expect(result.count).toBe(501);
  expect(Math.max(...result.pages)).toBeLessThanOrEqual(500);
});

it("retains deduplication beyond the hot run window until the requested TTL", async () => {
  expect(await scenario("/ttl")).toMatchObject({ same: true, status: "cancelled", deduplicated: true });
});

it("retries the original events after a queue outage and collects related rows only after delivery", async () => {
  const result = await scenario("/outbox");
  expect(result.stillPresent).toBe(1);
  expect(result.pending).toHaveLength(2);
  expect(result.pending.map((e: { attempts: number }) => e.attempts)).toEqual([1, 1]);
  expect(result.sent.sort()).toEqual(result.pending.map((e: { event_id: string }) => e.event_id).sort());
  expect(result.remaining).toEqual([0, 0, 0, 0]);
});

it.each([
  ["image", "CONTAINER_IMAGE_NOT_CONFIGURED"],
  ["image-missing", "CONTAINER_IMAGE_NOT_FOUND"],
  ["start-failed", "CONTAINER_START_FAILED"],
  ["timeout", "CONTAINER_START_DEADLINE_EXCEEDED"],
  ["ambiguous", null],
])("defers managed work without a lease, then fences the %s response", async (kind, reason) => {
  const { queued, result, reserved, settled } = await scenario("/managed-" + kind);
  expect(settled).toEqual(reason ? [{ name: reserved[1], reservationId: "id" }] : []);
  expect(queued).toMatchObject({ status: "queued", attempt_count: 0 });
  expect(queued.next_wakeup_at_ms).toBeGreaterThan(0);
  expect(reserved).toHaveLength(2);
  expect(reserved[0]).toMatch(/^ft-managed-v2\//);
  expect(reserved[1]).toBe(reserved[0]);
  expect(result.attempt_count).toBe(1);
  expect(result.status).toBe(reason ? "failed" : "leased");
  if (reason) expect(JSON.parse(result.error_json).code).toBe(reason);
});

it("honors the retry budget for transient failures without immediately dispatching twice", async () => {
  const { result, executions, reserved, settled } = await scenario("/managed-start-retry");
  expect(result).toMatchObject({ status: "retry_wait", attempt_count: 1 });
  expect(JSON.parse(result.error_json)).toMatchObject({ code: "CONTAINER_START_FAILED", retryable: true });
  expect(result.next_wakeup_at_ms).toBeGreaterThan(0);
  expect(executions).toBe(1);
  expect(settled).toEqual([{ name: reserved[1], reservationId: "id" }]);
});

it("ignores a late startup rejection after the same lease was acknowledged", async () => {
  const { result, executions, reserved, settled } = await scenario("/managed-start-late");
  expect(result).toMatchObject({ status: "running", attempt_count: 1, error_json: null });
  expect(executions).toBe(1);
  expect(settled).toEqual([{ name: reserved[1], reservationId: "id" }]);
});

it.each([
  ["ready", "leased", 1, true],
  ["stop-yes", "cancelled", 1, true],
  ["stop-no", "cancelling", 1, true],
  ["lost-receipt", "leased", 1, true],
  ["old", "leased", 1, false],
  ["expired", "queued", 0, true],
  ["cancelled", "cancelled", 0, true],
] as const)("settles only its own startup guard for %s", async (kind, status, attempts, supportsReceipts) => {
  const { result, executions, reserved, settled } = await scenario("/managed-" + kind);
  expect(result.status).toBe(status);
  expect(result.attempt_count).toBe(attempts);
  expect(executions).toBe(attempts);
  expect(settled).toEqual(supportsReceipts ? [{ name: reserved[1], reservationId: "id" }] : []);
});
