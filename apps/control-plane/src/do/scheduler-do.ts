import {
  assertRunTransition,
  PayloadRefSchema,
  WorkflowWaitSchema,
  WorkflowEventRequestSchema,
  WorkflowContinueAsNewSchema,
  type WorkflowWait,
  type WorkflowResume,
  type WorkflowEventRequest,
  type WorkflowContinueAsNew,
  createAttemptId,
  createEventId,
  createLeaseId,
  createRunId,
  createTicketId,
  isTerminalRunStatus,
  parseRunId,
  selectShard,
  type ExecutePayload,
  type LeaseHeartbeatItem,
  type MachinePreset,
  type PayloadRef,
  type ReleaseManifest,
  type RunDetail,
  type RunStatus,
  type RuntimeProfile,
  type StructuredTaskError,
  type TargetArch,
} from "@flaretask/protocol";
import { resolveVaultSecrets, type Env, type OutboxQueueMessage } from "../env.js";
import { instanceNamespace, managedKey, type ManagedReservation } from "./managed-capacity.js";
import { sha256Hex, signScopedToken } from "../lib/auth.js";
import { decryptSecretValue, signR2DownloadUrl } from "../lib/crypto.js";
import { computeNextCronFireMs, validateSchedules } from "../lib/cron.js";
import {
  SCHEDULER_DO_COLUMN_UPGRADES,
  SCHEDULER_DO_DDL,
  SCHEDULER_DO_POST_UPGRADE_DDL,
} from "../lib/sql-schemas.js";

export interface StoredBundlesInfo {
  codeR2Key: string;
  codeSha256: string;
  workerR2Key?: string;
  workerSha256?: string;
  depsByArch: Record<string, { r2Key: string; sha256: string }>;
}

export interface EnqueueRunInput {
  workflow?: boolean;
  workflowParent?: { runId: string; attemptId: string; leaseId: string };
  tenantId: string;
  projectId: string;
  environment: string;
  shardId: number;
  taskId: string;
  releaseId: string;
  releaseReady: boolean;
  pool: string;
  runtimeProfile: RuntimeProfile;
  machinePreset?: MachinePreset;
  requiredCaps?: string[];
  queueName?: string | null;
  queueConcurrencyLimit?: number | null;
  concurrencyKey: string | null;
  concurrencyLimit?: number | null;
  tags?: string[];
  parentRunId?: string | null;
  replayedFrom?: string;
  scheduleId?: string | null;
  bundles?: StoredBundlesInfo | null;
  idempotencyKey: string;
  idempotencyKeyTtlSec?: number | null;
  inputHash: string;
  inputRef: PayloadRef;
  maxAttempts: number;
  retryBackoff?: "exponential" | "fixed";
  retryFactor?: number;
  retryInitialDelayMs?: number;
  retryMaxDelayMs?: number;
  retryRandomize?: boolean;
  timeoutSec: number;
  leaseDurationSec: number;
  disconnectGraceSec: number;
  scheduledForMs: number | null;
  releaseWaitTimeoutSec: number;
  primaryRegion: string;
  callbackOrigin?: string;
  secrets?: Record<string, string>;
}

type RunRow = {
  run_id: string;
  tenant_id: string;
  project_id: string;
  environment: string;
  task_id: string;
  release_id: string;
  pool: string;
  runtime_profile: string;
  machine_preset: string;
  required_caps_json: string;
  queue_name: string | null;
  queue_concurrency_limit: number | null;
  concurrency_key: string | null;
  concurrency_limit: number | null;
  tags_json: string;
  parent_run_id: string | null;
  replayed_from: string | null;
  schedule_id: string | null;
  bundles_json: string | null;
  primary_region: string;
  idempotency_key: string;
  input_hash: string;
  input_ref_json: string;
  status: RunStatus;
  /** Null for ordinary tasks. A workflow may revisit queued within one logical attempt. */
  workflow_clock: number | null;
  resume_pending: number;
  attempt_count: number;
  max_attempts: number;
  retry_backoff: string;
  retry_factor: number;
  retry_initial_delay_ms: number;
  retry_max_delay_ms: number;
  retry_randomize: number;
  timeout_sec: number;
  lease_duration_sec: number;
  disconnect_grace_sec: number;
  active_attempt_id: string | null;
  active_lease_id: string | null;
  active_runner_id: string | null;
  active_slot_id: string | null;
  output_ref_json: string | null;
  error_json: string | null;
  scheduled_for_ms: number | null;
  release_wait_until_ms: number | null;
  next_wakeup_at_ms: number | null;
  ticket_seq: number;
  created_at_ms: number;
  updated_at_ms: number;
};

type ScheduleRow = {
  workflow: number;
  schedule_id: string;
  tenant_id: string;
  project_id: string;
  environment: string;
  release_id: string;
  task_id: string;
  pool: string;
  runtime_profile: string;
  machine_preset: string;
  required_caps_json: string;
  queue_name: string | null;
  queue_concurrency_limit: number | null;
  bundles_json: string | null;
  max_attempts: number;
  retry_backoff: string;
  retry_factor: number;
  retry_initial_delay_ms: number;
  retry_max_delay_ms: number;
  retry_randomize: number;
  timeout_sec: number;
  lease_duration_sec: number;
  disconnect_grace_sec: number;
  cron_expr: string;
  timezone: string;
  enabled: number;
  consecutive_failures: number;
  max_consecutive_failures: number | null;
  paused_reason: string | null;
  next_fire_ms: number | null;
  last_fire_ms: number | null;
};

const IO_LANES_PER_INSTANCE = 16;
const ARCHIVE_GC_INTERVAL_MS = 5 * 60_000;

function isManagedCloudflarePool(pool: string): boolean {
  return pool === "cloudflare" || pool === "worker";
}

function parseTagsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * SchedulerDO (v0.2):
 * Single source of truth for Run state machine, version pinning, fencing-token leases,
 * named queues + concurrency-key serialization, durable steps, IANA-timezone Cron schedules,
 * transactional Outbox, batched Alarm, non-blocking managed push dispatch, and hot SQLite archival GC.
 */
export class SchedulerDO {
  private initialized = false;
  /** Fallback for signing bundle URLs when a timer wakes an evicted scheduler. */
  private callbackOrigin: string | null = null;
  /** Ephemeral runtime secrets cache per enqueue (NEVER persisted in SQLite). */
  private pendingSecrets = new Map<string, Record<string, string>>();
  /** Event-driven in-memory waiters for `GET /runs/:id/wait` (eliminates 150ms Worker polling storm). */
  private readonly terminalWaiters = new Map<string, Set<() => void>>();
  /** Throttles D1 archive retention GC to once per 5 minutes per DO instance instead of every alarm tick. */
  private lastArchiveGcAtMs = 0;
  /** Cached `(projectId, environment)` scope so archive GC hits `idx_run_read_index_gc` instead of scanning cross-tenant. */
  private scopeHint: { projectId: string; environment: string } | null = null;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env
  ) {}

  private ensureSchema(): void {
    if (this.initialized) return;
    const sql = this.ctx.storage.sql;
    sql.exec(SCHEDULER_DO_DDL);
    for (const [table, columns] of Object.entries(SCHEDULER_DO_COLUMN_UPGRADES)) {
      const existing = new Set(
        sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name)
      );
      for (const [name, definition] of Object.entries(columns)) {
        if (!existing.has(name)) {
          sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        }
      }
    }
    sql.exec(SCHEDULER_DO_POST_UPGRADE_DDL);
    this.callbackOrigin = sql.exec<{ origin: string }>(
      "SELECT origin FROM scheduler_origin WHERE singleton = 1"
    ).toArray()[0]?.origin ?? null;
    this.initialized = true;
  }

  private rememberOrigin(value?: string): void {
    if (!value || this.env.CONTROL_PLANE_CALLBACK_URL || value === this.callbackOrigin) return;
    // Only persist the public origin, never a request URL, query string or credentials.
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO scheduler_origin (singleton, origin) VALUES (1, ?)", url.origin
    );
    this.callbackOrigin = url.origin;
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);

    try {
      if (request.method === "POST" && url.pathname === "/enqueue") {
        const body = (await request.json()) as EnqueueRunInput;
        this.rememberOrigin(body.callbackOrigin);
        return this.handleEnqueue(body);
      }
      if (request.method === "GET" && url.pathname.startsWith("/runs/")) {
        const rest = url.pathname.slice("/runs/".length);
        if (rest.endsWith("/wait")) {
          const runId = decodeURIComponent(rest.slice(0, -"/wait".length));
          const rawTimeoutMs = Number(url.searchParams.get("timeoutMs") ?? "20000");
          const timeoutMs = Math.min(25_000, Math.max(50, Number.isFinite(rawTimeoutMs) ? rawTimeoutMs : 20_000));
          const parentRunId = url.searchParams.get("parentRunId");
          return this.handleWaitRun(runId, timeoutMs, parentRunId, request.signal);
        }
        const runId = decodeURIComponent(rest);
        return this.handleGetRun(runId, url.searchParams.has("diagnostics"));
      }
      // Only the authenticated replay handler requests this record. Never add
      // the original input or its storage key to public run details.
      if (request.method === "POST" && url.pathname === "/replay-source") {
        const scope = await request.json<{ runId: string; projectId: string; tenantId: string; environment: string }>();
        const run = this.getRunRow(scope.runId);
        if (!run || run.project_id !== scope.projectId || run.environment !== scope.environment ||
            run.tenant_id !== scope.tenantId) {
          return Response.json({ error: "ORIGINAL_RUN_NOT_FOUND" }, { status: 404 });
        }
        return Response.json({
          taskId: run.task_id, releaseId: run.release_id, pool: run.pool, queueName: run.queue_name,
          concurrencyKey: run.concurrency_key, tags: parseTagsJson(run.tags_json),
          inputRefJson: run.input_ref_json, inputHash: run.input_hash,
        });
      }
      if (request.method === "POST" && url.pathname === "/cancel") {
        const { runId } = (await request.json()) as { runId: string };
        return this.handleCancel(runId);
      }
      if (request.method === "POST" && url.pathname === "/workflow-event") {
        const body = await request.json<{ runId: string; event: WorkflowEventRequest }>();
        const event = WorkflowEventRequestSchema.safeParse(body.event);
        if (!event.success) return Response.json({ error: "INVALID_WORKFLOW_EVENT" }, { status: 400 });
        return this.handleWorkflowEvent(body.runId, event.data);
      }
      if (request.method === "POST" && url.pathname === "/cancel-confirmed") {
        const { runId, attemptId, leaseId } = (await request.json()) as {
          runId: string;
          attemptId: string;
          leaseId: string;
        };
        return this.handleCancelConfirmed(runId, attemptId, leaseId);
      }
      if (request.method === "POST" && url.pathname === "/release-ready") {
        const { releaseId, ready, failureReason } = (await request.json()) as {
          releaseId: string;
          ready: boolean;
          failureReason?: string;
        };
        return this.handleReleaseNotification(releaseId, ready, failureReason);
      }
      if (request.method === "POST" && url.pathname === "/sync-schedules") {
        const body = (await request.json()) as {
          tenantId: string;
          manifest: ReleaseManifest;
          callbackOrigin?: string;
        };
        this.rememberOrigin(body.callbackOrigin);
        return this.handleSyncSchedules(body.tenantId, body.manifest);
      }
      if (request.method === "GET" && url.pathname === "/schedules") {
        const rows = this.ctx.storage.sql
          .exec<ScheduleRow>(`SELECT * FROM schedules ORDER BY schedule_id ASC`)
          .toArray();
        return Response.json({ schedules: rows });
      }
      const resumeScheduleMatch = /^\/schedules\/([^/]+)\/resume$/.exec(url.pathname);
      if (request.method === "POST" && resumeScheduleMatch) {
        return this.handleResumeSchedule(decodeURIComponent(resumeScheduleMatch[1]!));
      }
      if (request.method === "POST" && url.pathname === "/schedule-outcome") {
        const body = (await request.json()) as { scheduleId: string; ok: boolean };
        await this.recordScheduleOutcome(body.scheduleId, body.ok);
        return Response.json({ ok: true });
      }
      if (request.method === "POST" && url.pathname === "/grant-lease") {
        const body = (await request.json()) as {
          runId: string;
          runnerId: string;
          slotId: string;
          runnerArch?: TargetArch;
          runnerKind?: string;
          bundles?: ExecutePayload["bundles"];
        };
        return this.handleGrantLease(body);
      }
      if (request.method === "POST" && url.pathname === "/verify-lease") {
        const body = (await request.json()) as {
          runId: string;
          attemptId: string;
          leaseId: string;
        };
        const run = this.getRunRow(body.runId);
        const valid = Boolean(
          run &&
            run.active_attempt_id === body.attemptId &&
            run.active_lease_id === body.leaseId &&
            (run.status === "leased" || run.status === "running")
        );
        return Response.json({ valid, status: run?.status ?? null });
      }
      if (request.method === "POST" && url.pathname === "/ack") {
        const body = (await request.json()) as {
          runId: string;
          attemptId: string;
          leaseId: string;
        };
        return this.handleAck(body);
      }
      if (request.method === "POST" && url.pathname === "/heartbeat-batch") {
        const body = (await request.json()) as { leases: LeaseHeartbeatItem[] };
        return this.handleHeartbeatBatch(body.leases);
      }
      if (request.method === "POST" && url.pathname === "/step-commit") {
        const body = (await request.json()) as {
          runId: string;
          attemptId: string;
          leaseId: string;
          stepKey: string;
          output: PayloadRef;
        };
        return this.handleStepCommit(body);
      }
      if (request.method === "POST" && url.pathname === "/complete") {
        const body = (await request.json()) as {
          runId: string;
          attemptId: string;
          leaseId: string;
          ok: boolean;
          suspend?: WorkflowWait;
          continueAsNew?: WorkflowContinueAsNew;
          output?: PayloadRef;
          error?: StructuredTaskError;
        };
        return this.handleComplete(body);
      }
      if (request.method === "POST" && url.pathname === "/capacity-available") {
        this.ctx.waitUntil(this.dispatchQueuedManagedRuns(4));
        return Response.json({ ok: true });
      }
      if (request.method === "GET" && url.pathname === "/release-refs") {
        const releaseId = url.searchParams.get("releaseId") ?? "";
        return this.handleCountReleaseRefs(releaseId);
      }
      if (
        request.method === "POST" &&
        url.pathname === "/dev/run-alarm" &&
        this.env.ENVIRONMENT === "development"
      ) {
        const body = (await request.json().catch(() => ({}))) as {
          forceExpireRunId?: string;
          forceImmediateRetryRunId?: string;
          forceCronScheduleId?: string;
          forceExpireIdempotencyKey?: string;
          forceArchiveGc?: boolean;
        };
        if (body.forceArchiveGc !== false) {
          this.lastArchiveGcAtMs = 0;
        }
        if (body.forceExpireRunId) {
          this.ctx.storage.sql.exec(
            `UPDATE runs SET next_wakeup_at_ms = ? WHERE run_id = ?`,
            Date.now() - 1_000,
            body.forceExpireRunId
          );
        }
        if (body.forceImmediateRetryRunId) {
          this.ctx.storage.sql.exec(
            `UPDATE runs SET next_wakeup_at_ms = ? WHERE run_id = ? AND status = 'retry_wait'`,
            Date.now() - 1_000,
            body.forceImmediateRetryRunId
          );
        }
        if (body.forceCronScheduleId) {
          this.ctx.storage.sql.exec(
            `UPDATE schedules SET next_fire_ms = ? WHERE schedule_id = ?`,
            Date.now() - 1_000,
            body.forceCronScheduleId
          );
        }
        if (body.forceExpireIdempotencyKey) {
          this.ctx.storage.sql.exec(
            `UPDATE idempotency_keys SET expires_at_ms = ? WHERE idempotency_key = ?`,
            Date.now() - 1_000,
            body.forceExpireIdempotencyKey
          );
        }
        await this.alarm();
        return Response.json({ ok: true });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({ error: message }, { status: 500 });
    }
  }

  /**
   * Single DO Alarm handler — strictly cursor-batched to avoid thundering-herd CPU timeouts.
   */
  async alarm(): Promise<void> {
    this.ensureSchema();
    const now = Date.now();
    const batchLimit = Math.max(10, Number(this.env.MAX_ALARM_BATCH_SIZE || "150"));
    let processed = 0;

    // 1. Fire due dynamic Cron schedules with deterministic idempotency key `cron:{scheduleId}:{epoch}`
    const dueSchedules = this.ctx.storage.sql
      .exec<ScheduleRow>(
        `SELECT * FROM schedules WHERE enabled = 1 AND next_fire_ms IS NOT NULL AND next_fire_ms <= ?
         ORDER BY next_fire_ms ASC LIMIT ?`,
        now,
        batchLimit
      )
      .toArray();

    const shardCountCache = new Map<string, number>();
    for (const sched of dueSchedules) {
      this.scopeHint ??= { projectId: sched.project_id, environment: sched.environment };
      const fireMs = sched.next_fire_ms ?? now;
      const fireEpochSec = Math.floor(fireMs / 1000);
      const nextFireMs = computeNextCronFireMs(
        sched.cron_expr,
        Math.max(now, fireMs),
        sched.timezone || "UTC"
      );
      this.ctx.storage.sql.exec(
        `UPDATE schedules SET last_fire_ms = ?, next_fire_ms = ? WHERE schedule_id = ?`,
        fireMs,
        nextFireMs,
        sched.schedule_id
      );

      const cronInput = {
        scheduledAt: new Date(fireMs).toISOString(),
        timezone: sched.timezone || "UTC",
        scheduleId: sched.schedule_id,
      };
      const inputJson = JSON.stringify(cronInput);
      const inputHash = await sha256Hex(inputJson);

      const envScopeKey = `${sched.project_id}:${sched.environment}`;
      let shardCount = shardCountCache.get(envScopeKey);
      if (shardCount === undefined) {
        shardCount = 1;
        if (this.env.CATALOG_DB) {
          try {
            const envRow = await this.env.CATALOG_DB.prepare(
              `SELECT scheduler_shard_count FROM environments WHERE project_id = ? AND environment = ?`
            )
              .bind(sched.project_id, sched.environment)
              .first<{ scheduler_shard_count: number }>();
            if (envRow && envRow.scheduler_shard_count > 1) {
              shardCount = envRow.scheduler_shard_count;
            }
          } catch {
            shardCount = 1;
          }
        }
        shardCountCache.set(envScopeKey, shardCount);
      }

      const partitionKey = sched.queue_name ? `queue:${sched.queue_name}` : `cron:${sched.schedule_id}`;
      const targetShardId = selectShard(partitionKey, shardCount);
      const enqueueInput: EnqueueRunInput = {
        tenantId: sched.tenant_id,
        projectId: sched.project_id,
        environment: sched.environment,
        shardId: targetShardId,
        taskId: sched.task_id,
        workflow: Boolean(sched.workflow),
        releaseId: sched.release_id,
        releaseReady: true,
        pool: sched.pool,
        runtimeProfile: sched.runtime_profile as RuntimeProfile,
        machinePreset: (sched.machine_preset || "basic") as MachinePreset,
        requiredCaps: parseTagsJson(sched.required_caps_json),
        queueName: sched.queue_name,
        queueConcurrencyLimit: sched.queue_concurrency_limit,
        concurrencyKey: null,
        concurrencyLimit: null,
        tags: ["schedule", `schedule:${sched.schedule_id}`],
        scheduleId: sched.schedule_id,
        bundles: sched.bundles_json ? (JSON.parse(sched.bundles_json) as StoredBundlesInfo) : null,
        idempotencyKey: `cron:${sched.schedule_id}:${fireEpochSec}`,
        inputHash,
        inputRef: {
          kind: "inline",
          json: cronInput,
          sizeBytes: new TextEncoder().encode(inputJson).byteLength,
        },
        maxAttempts: sched.max_attempts,
        retryBackoff: (sched.retry_backoff === "fixed" ? "fixed" : "exponential"),
        retryFactor: sched.retry_factor ?? 2,
        retryInitialDelayMs: sched.retry_initial_delay_ms ?? 2_000,
        retryMaxDelayMs: sched.retry_max_delay_ms ?? 120_000,
        retryRandomize: sched.retry_randomize !== 0,
        timeoutSec: sched.timeout_sec,
        leaseDurationSec: sched.lease_duration_sec,
        disconnectGraceSec: sched.disconnect_grace_sec,
        scheduledForMs: null,
        releaseWaitTimeoutSec: 60,
        primaryRegion: "enam",
        callbackOrigin: this.env.CONTROL_PLANE_CALLBACK_URL ?? this.callbackOrigin ?? undefined,
      };

      if (targetShardId === 0) {
        await this.handleEnqueue(enqueueInput);
      } else {
        const targetStub = this.env.SCHEDULER_DO.get(
          this.env.SCHEDULER_DO.idFromName(`${sched.project_id}:${sched.environment}:s${targetShardId}`)
        );
        await targetStub.fetch("https://scheduler.internal/enqueue", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(enqueueInput),
        });
      }
      processed++;
    }

    // 2. Flush pending Outbox events to Cloudflare Queues
    processed += await this.flushPendingOutbox(now, batchLimit);

    // 3. Process due runs (waiting_release timeout, scheduled -> queued, lease/ack expiry, retry_wait)
    const dueRuns = this.ctx.storage.sql
      .exec<RunRow>(
        `SELECT * FROM runs
         WHERE next_wakeup_at_ms IS NOT NULL AND next_wakeup_at_ms <= ?
         ORDER BY next_wakeup_at_ms ASC LIMIT ?`,
        now,
        batchLimit
      )
      .toArray();

    for (const candidate of dueRuns) {
      // An earlier dispatch yielded to another DO. Check that the deadline still applies.
      const run = this.getRunRow(candidate.run_id);
      if (!run || run.next_wakeup_at_ms === null || run.next_wakeup_at_ms > now) continue;
      await this.processDueRun(run, now);
      processed++;
    }

    // 4. Hot SQLite Archival GC (prevents hitting the 10 GB DO SQLite limit)
    const retentionDays = Math.max(1, Number(this.env.HOT_RETENTION_DAYS || "7"));
    const cutoffMs = now - retentionDays * 86_400_000;
    const sql = this.ctx.storage.sql;
    sql.exec(`DELETE FROM idempotency_keys WHERE rowid IN (
      SELECT rowid FROM idempotency_keys WHERE expires_at_ms <= ? LIMIT 100
    )`, now);
    // A longer idempotency window must still resolve to the original run. Keep
    // the entire record until its final event is delivered and the key expires.
    const expired = sql.exec<{ run_id: string }>(
      `SELECT r.run_id FROM runs r
       WHERE r.status IN ('succeeded', 'failed', 'cancelled') AND r.updated_at_ms < ?
         AND NOT EXISTS (SELECT 1 FROM runs p WHERE p.run_id = r.parent_run_id
           AND p.workflow_clock IS NOT NULL AND p.status NOT IN ('succeeded','failed','cancelled'))
         AND NOT EXISTS (SELECT 1 FROM idempotency_keys i
           WHERE i.idempotency_key = r.idempotency_key AND i.run_id = r.run_id AND i.expires_at_ms > ?)
         AND NOT EXISTS (SELECT 1 FROM outbox_events o
           WHERE o.run_id = r.run_id AND o.delivered_at_ms IS NULL)
       LIMIT 100`, cutoffMs, now
    ).toArray().map(row => row.run_id);
    if (expired.length) {
      const placeholders = expired.map(() => "?").join(",");
      for (const table of ["attempts", "steps", "workflow_events", "workflow_waits", "outbox_events", "runs"]) {
        sql.exec(`DELETE FROM ${table} WHERE run_id IN (${placeholders})`, ...expired);
      }
    }

    // 4b. Indexed, throttled Archive Retention GC for D1 read index, DLQ, and R2 per-run logs/artifacts
    // Throttled to once per 5 minutes per DO instance and scoped to `idx_run_read_index_gc` so D1 never performs full-table scans.
    const archiveRetentionDays = Math.max(
      retentionDays,
      Number(this.env.ARCHIVE_RETENTION_DAYS || "30")
    );
    const archiveCutoffMs = now - archiveRetentionDays * 86_400_000;
    if (
      this.env.CATALOG_DB &&
      this.env.ARTIFACTS_BUCKET &&
      now - this.lastArchiveGcAtMs >= ARCHIVE_GC_INTERVAL_MS
    ) {
      this.lastArchiveGcAtMs = now;
      try {
        const scope =
          this.scopeHint ??
          (() => {
            const r =
              sql.exec<{ project_id: string; environment: string }>(
                `SELECT project_id, environment FROM runs LIMIT 1`
              ).toArray()[0] ??
              sql.exec<{ project_id: string; environment: string }>(
                `SELECT project_id, environment FROM schedules LIMIT 1`
              ).toArray()[0];
            if (r) this.scopeHint = { projectId: r.project_id, environment: r.environment };
            return this.scopeHint;
          })();

        const stmt = scope
          ? this.env.CATALOG_DB.prepare(
              `SELECT run_id, tenant_id, project_id, environment FROM run_read_index
               WHERE project_id = ? AND environment = ?
                 AND status IN ('succeeded', 'failed', 'cancelled') AND updated_at_ms < ?
               ORDER BY updated_at_ms ASC LIMIT 25`
            ).bind(scope.projectId, scope.environment, archiveCutoffMs)
          : this.env.CATALOG_DB.prepare(
              `SELECT run_id, tenant_id, project_id, environment FROM run_read_index
               WHERE status IN ('succeeded', 'failed', 'cancelled') AND updated_at_ms < ?
               ORDER BY updated_at_ms ASC LIMIT 25`
            ).bind(archiveCutoffMs);

        const { results: expiredIndex } = await stmt.all<{
          run_id: string;
          tenant_id: string;
          project_id: string;
          environment: string;
        }>();

        if (scope) {
          await this.env.CATALOG_DB.prepare(
            `DELETE FROM shard_idempotency_keys WHERE project_id = ? AND environment = ? AND expires_at_ms <= ?`
          )
            .bind(scope.projectId, scope.environment, now)
            .run()
            .catch(() => {});
        }

        for (const row of expiredIndex) {
          for (const prefix of [
            `tenants/${row.tenant_id}/projects/${row.project_id}/logs/${row.run_id}/`,
            `tenants/${row.tenant_id}/projects/${row.project_id}/runs/${row.run_id}/`,
          ]) {
            let cursor: string | undefined;
            do {
              const listed = await this.env.ARTIFACTS_BUCKET.list({ prefix, cursor, limit: 500 });
              if (listed.objects.length > 0) {
                await this.env.ARTIFACTS_BUCKET.delete(listed.objects.map((o) => o.key));
              }
              cursor = listed.truncated ? listed.cursor : undefined;
            } while (cursor);
          }
          await this.env.CATALOG_DB.prepare(
            `DELETE FROM dlq_entries WHERE run_id = ? AND project_id = ? AND environment = ?`
          )
            .bind(row.run_id, row.project_id, row.environment)
            .run();
          await this.env.CATALOG_DB.prepare(`DELETE FROM run_read_index WHERE run_id = ?`)
            .bind(row.run_id)
            .run();
        }
      } catch {
        // Best-effort archive cleanup; never block core scheduler alarm progress.
      }
    }

    // 5. Re-arm Alarm
    if (processed >= batchLimit || expired.length === 100) {
      await this.ctx.storage.setAlarm(now + 100);
    } else {
      await this.scheduleNextAlarm();
    }
  }

  private async flushPendingOutbox(now: number, limit: number): Promise<number> {
    const pendingOutbox = this.ctx.storage.sql
      .exec<{ event_id: string; payload_json: string; attempts: number }>(
        `SELECT event_id, payload_json, attempts FROM outbox_events
         WHERE delivered_at_ms IS NULL AND next_retry_at_ms <= ?
         ORDER BY next_retry_at_ms ASC LIMIT ?`,
        now,
        limit
      )
      .toArray();

    let count = 0;
    for (const evt of pendingOutbox) {
      try {
        const msg = JSON.parse(evt.payload_json) as OutboxQueueMessage;
        await this.env.EVENTS_QUEUE.send(msg);
        this.ctx.storage.sql.exec(
          `UPDATE outbox_events SET delivered_at_ms = ? WHERE event_id = ?`,
          now,
          evt.event_id
        );
      } catch {
        const nextAttempts = evt.attempts + 1;
        const backoffMs = Math.min(300_000, 1_000 * 2 ** Math.min(nextAttempts, 8));
        this.ctx.storage.sql.exec(
          `UPDATE outbox_events SET attempts = ?, next_retry_at_ms = ? WHERE event_id = ?`,
          nextAttempts,
          now + backoffMs,
          evt.event_id
        );
      }
      count++;
    }
    return count;
  }

  private async handleSyncSchedules(
    tenantId: string,
    manifest: ReleaseManifest
  ): Promise<Response> {
    this.scopeHint = { projectId: manifest.projectId, environment: manifest.environment };
    const now = Date.now();
    const bundles: StoredBundlesInfo = {
      codeR2Key: manifest.codeBundle.r2Key,
      codeSha256: manifest.codeBundle.sha256,
      ...(manifest.workerBundle
        ? { workerR2Key: manifest.workerBundle.r2Key, workerSha256: manifest.workerBundle.sha256 }
        : {}),
      depsByArch: Object.fromEntries(
        Object.entries(manifest.depsBundles).map(([arch, ref]) => [
          arch,
          { r2Key: ref.r2Key, sha256: ref.sha256 },
        ])
      ),
    };

    const activeIds = validateSchedules(manifest, now);
    const existing = this.ctx.storage.sql
      .exec<{ schedule_id: string }>(`SELECT schedule_id FROM schedules`)
      .toArray();
    for (const row of existing) {
      if (!activeIds.has(row.schedule_id)) {
        this.ctx.storage.sql.exec(
          `UPDATE schedules SET enabled = 0, next_fire_ms = NULL WHERE schedule_id = ?`,
          row.schedule_id
        );
      }
    }

    for (const s of manifest.schedules) {
      const taskDef = manifest.tasks.find((t) => t.id === s.taskId);
      if (!taskDef) continue;
      const tz = s.timezone || "UTC";
      const nextFireMs = s.enabled ? activeIds.get(s.id)! : null;
      this.ctx.storage.sql.exec(
        `INSERT INTO schedules (
          schedule_id, tenant_id, project_id, environment, release_id, task_id, workflow,
          pool, runtime_profile, machine_preset, required_caps_json, queue_name, queue_concurrency_limit, bundles_json,
          max_attempts, retry_backoff, retry_factor, retry_initial_delay_ms, retry_max_delay_ms, retry_randomize,
          timeout_sec, lease_duration_sec, disconnect_grace_sec, cron_expr, timezone, enabled,
          consecutive_failures, max_consecutive_failures, paused_reason, next_fire_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?)
        ON CONFLICT(schedule_id) DO UPDATE SET
          workflow = excluded.workflow,
          task_id = excluded.task_id,
          release_id = excluded.release_id,
          pool = excluded.pool,
          runtime_profile = excluded.runtime_profile,
          machine_preset = excluded.machine_preset,
          required_caps_json = excluded.required_caps_json,
          queue_name = excluded.queue_name,
          queue_concurrency_limit = excluded.queue_concurrency_limit,
          bundles_json = excluded.bundles_json,
          max_attempts = excluded.max_attempts,
          retry_backoff = excluded.retry_backoff,
          retry_factor = excluded.retry_factor,
          retry_initial_delay_ms = excluded.retry_initial_delay_ms,
          retry_max_delay_ms = excluded.retry_max_delay_ms,
          retry_randomize = excluded.retry_randomize,
          timeout_sec = excluded.timeout_sec,
          lease_duration_sec = excluded.lease_duration_sec,
          disconnect_grace_sec = excluded.disconnect_grace_sec,
          cron_expr = excluded.cron_expr,
          timezone = excluded.timezone,
          enabled = excluded.enabled,
          consecutive_failures = 0,
          max_consecutive_failures = excluded.max_consecutive_failures,
          paused_reason = NULL,
          next_fire_ms = excluded.next_fire_ms`,
        s.id,
        tenantId,
        manifest.projectId,
        manifest.environment,
        manifest.releaseId,
        s.taskId,
        taskDef.workflow ? 1 : 0,
        taskDef.pool,
        taskDef.runtime,
        taskDef.machine ?? "basic",
        JSON.stringify(taskDef.requiredCaps ?? []),
        taskDef.queueName ?? null,
        taskDef.queueConcurrencyLimit ?? null,
        JSON.stringify(bundles),
        taskDef.retry.maxAttempts,
        taskDef.retry.backoff,
        taskDef.retry.factor,
        taskDef.retry.initialDelayMs,
        taskDef.retry.maxDelayMs,
        taskDef.retry.randomize ? 1 : 0,
        taskDef.timeoutSec,
        taskDef.leaseDurationSec,
        taskDef.retry.disconnectGraceSec,
        s.cron,
        tz,
        s.enabled ? 1 : 0,
        s.circuitBreaker?.maxConsecutiveFailures ?? null,
        nextFireMs
      );
    }

    await this.scheduleNextAlarm();
    return Response.json({ synced: manifest.schedules.length });
  }

  private async handleEnqueue(input: EnqueueRunInput): Promise<Response> {
    this.scopeHint = { projectId: input.projectId, environment: input.environment };
    const now = Date.now();
    if (input.workflowParent) {
      // The gateway did async lookups since verifying this lease. Check it again
      // in the same SQLite turn as the child insert.
      const p = input.workflowParent;
      const parent = this.getRunRow(p.runId);
      if (!parent || parent.workflow_clock === null || parent.status !== "running" ||
          parent.active_attempt_id !== p.attemptId || parent.active_lease_id !== p.leaseId ||
          parent.release_id !== input.releaseId || p.runId !== input.parentRunId) {
        return Response.json({ error: "STALE_WORKFLOW_PARENT" }, { status: 409 });
      }
    }

    const existing = this.ctx.storage.sql
      .exec<{ run_id: string; task_id: string; input_hash: string }>(
        `SELECT run_id, task_id, input_hash FROM idempotency_keys
         WHERE idempotency_key = ? AND expires_at_ms > ?`,
        input.idempotencyKey,
        now
      )
      .toArray()[0];

    if (existing) {
      if (existing.task_id !== input.taskId || existing.input_hash !== input.inputHash) {
        return Response.json(
          {
            error: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already used with different taskId or input payload",
            existingRunId: existing.run_id,
          },
          { status: 409 }
        );
      }
      const existingRun = this.getRunRow(existing.run_id);
      if (existingRun) {
        if (input.workflowParent && (existingRun.parent_run_id !== input.parentRunId ||
            existingRun.release_id !== input.releaseId)) {
          return Response.json({ error: "IDEMPOTENCY_CONFLICT" }, { status: 409 });
        }
        return Response.json({
          runId: existingRun.run_id,
          status: existingRun.status,
          releaseId: existingRun.release_id,
          deduplicated: true,
        });
      }
    }

    const runId = createRunId(input.shardId);
    if (input.secrets && Object.keys(input.secrets).length > 0 && !input.pool.startsWith("dev:")) {
      this.pendingSecrets.set(runId, input.secrets);
    }

    const initialStatus: RunStatus = !input.releaseReady
      ? "waiting_release"
      : input.scheduledForMs && input.scheduledForMs > now
        ? "scheduled"
        : "queued";

    const releaseWaitUntilMs =
      initialStatus === "waiting_release" ? now + input.releaseWaitTimeoutSec * 1000 : null;
    const nextWakeupAtMs =
      initialStatus === "waiting_release"
        ? releaseWaitUntilMs
        : initialStatus === "scheduled"
          ? input.scheduledForMs
          : now + 30_000;

    const ttlSec = input.idempotencyKeyTtlSec ?? 7 * 86_400;
    const idempotencyExpiresAtMs = now + ttlSec * 1_000;
    const tags = input.tags ?? [];

    this.ctx.storage.sql.exec(
      `INSERT INTO runs (
        run_id, tenant_id, project_id, environment, task_id, release_id, pool, workflow_clock,
        runtime_profile, machine_preset, required_caps_json, queue_name, queue_concurrency_limit, concurrency_key, concurrency_limit,
        tags_json, parent_run_id, replayed_from, schedule_id, bundles_json, primary_region,
        idempotency_key, input_hash, input_ref_json, status, attempt_count, max_attempts,
        retry_backoff, retry_factor, retry_initial_delay_ms, retry_max_delay_ms, retry_randomize,
        timeout_sec, lease_duration_sec, disconnect_grace_sec, scheduled_for_ms,
        release_wait_until_ms, next_wakeup_at_ms, ticket_seq, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      runId,
      input.tenantId,
      input.projectId,
      input.environment,
      input.taskId,
      input.releaseId,
      input.pool,
      input.workflow ? 0 : null,
      input.runtimeProfile,
      input.machinePreset ?? "basic",
      JSON.stringify(input.requiredCaps ?? []),
      input.queueName ?? null,
      input.queueConcurrencyLimit ?? null,
      input.concurrencyKey,
      input.concurrencyLimit ?? null,
      JSON.stringify(tags),
      input.parentRunId ?? null,
      input.replayedFrom ?? null,
      input.scheduleId ?? null,
      input.bundles ? JSON.stringify(input.bundles) : null,
      input.primaryRegion,
      input.idempotencyKey,
      input.inputHash,
      JSON.stringify(input.inputRef),
      initialStatus,
      input.maxAttempts,
      input.retryBackoff ?? "exponential",
      input.retryFactor ?? 2,
      input.retryInitialDelayMs ?? 2_000,
      input.retryMaxDelayMs ?? 120_000,
      input.retryRandomize === false ? 0 : 1,
      input.timeoutSec,
      input.leaseDurationSec,
      input.disconnectGraceSec,
      input.scheduledForMs,
      releaseWaitUntilMs,
      nextWakeupAtMs,
      now,
      now
    );

    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO idempotency_keys (
        idempotency_key, run_id, task_id, input_hash, created_at_ms, expires_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?)`,
      input.idempotencyKey,
      runId,
      input.taskId,
      input.inputHash,
      now,
      idempotencyExpiresAtMs
    );

    this.publishRun(runId, "run.created");

    await this.scheduleNextAlarm();

    if (initialStatus === "queued") {
      this.ctx.waitUntil(this.dispatchQueuedRun(runId));
    }

    return Response.json(
      {
        runId,
        status: initialStatus,
        releaseId: input.releaseId,
        createdAtMs: now,
        deduplicated: false,
      },
      { status: 202 }
    );
  }

  private hasConcurrencyCapacity(run: RunRow): boolean {
    return this.blockingLimit(run) === null;
  }

  private blockingLimit(run: RunRow): "concurrency" | "queue" | null {
    if (run.concurrency_key && run.concurrency_limit) {
      const row = this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM runs
           WHERE concurrency_key = ?
             AND status IN ('leased', 'running', 'cancelling')`,
          run.concurrency_key
        )
        .toArray()[0];
      if ((row?.cnt ?? 0) >= run.concurrency_limit) return "concurrency";
    }

    if (run.queue_name && run.queue_concurrency_limit) {
      const row = this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM runs
           WHERE queue_name = ?
             AND status IN ('leased', 'running', 'cancelling')`,
          run.queue_name
        )
        .toArray()[0];
      if ((row?.cnt ?? 0) >= run.queue_concurrency_limit) return "queue";
    }

    return null;
  }

  private async releaseNextWaiters(
    concurrencyKey: string | null,
    queueName: string | null
  ): Promise<void> {
    const dispatched = new Set<string>();

    if (concurrencyKey) {
      const nextQueued = this.ctx.storage.sql
        .exec<RunRow>(
          `SELECT * FROM runs
           WHERE concurrency_key = ? AND status = 'queued'
           ORDER BY created_at_ms ASC LIMIT 1`,
          concurrencyKey
        )
        .toArray()[0];
      if (nextQueued && this.hasConcurrencyCapacity(nextQueued)) {
        dispatched.add(nextQueued.run_id);
        await this.dispatchQueuedRun(nextQueued.run_id);
      }
    }

    if (queueName) {
      const nextQueued = this.ctx.storage.sql
        .exec<RunRow>(
          `SELECT * FROM runs
           WHERE queue_name = ? AND status = 'queued'
           ORDER BY created_at_ms ASC LIMIT 1`,
          queueName
        )
        .toArray()[0];
      if (nextQueued && !dispatched.has(nextQueued.run_id) && this.hasConcurrencyCapacity(nextQueued)) {
        dispatched.add(nextQueued.run_id);
        await this.dispatchQueuedRun(nextQueued.run_id);
      }
    }

    // Event-driven wake for unqueued / non-named-queue managed tasks waiting on container capacity
    const nextManaged = this.ctx.storage.sql
      .exec<RunRow>(
        `SELECT * FROM runs
         WHERE pool IN ('cloudflare', 'worker') AND status = 'queued'
         ORDER BY created_at_ms ASC LIMIT 2`
      )
      .toArray();
    for (const candidate of nextManaged) {
      if (!dispatched.has(candidate.run_id) && this.hasConcurrencyCapacity(candidate)) {
        dispatched.add(candidate.run_id);
        await this.dispatchQueuedRun(candidate.run_id);
        break;
      }
    }
  }

  private async dispatchQueuedManagedRuns(maxBatch = 4): Promise<void> {
    const queued = this.ctx.storage.sql
      .exec<RunRow>(
        `SELECT * FROM runs
         WHERE pool IN ('cloudflare', 'worker') AND status = 'queued'
         ORDER BY created_at_ms ASC LIMIT ?`,
        maxBatch
      )
      .toArray();
    for (const run of queued) {
      if (!this.hasConcurrencyCapacity(run)) continue;
      await this.dispatchQueuedRun(run.run_id);
    }
  }

  private computeRetryDelayMs(run: RunRow): number {
    const initial = Math.max(200, run.retry_initial_delay_ms || 2_000);
    const maxDelay = Math.max(200, run.retry_max_delay_ms || 120_000);
    const factor = Math.max(1, run.retry_factor || 2);
    const exponent = Math.max(0, run.attempt_count - 1);

    const baseDelay =
      run.retry_backoff === "fixed"
        ? Math.min(maxDelay, initial)
        : Math.min(maxDelay, Math.round(initial * Math.pow(factor, exponent)));

    if (run.retry_randomize === 0) return baseDelay;
    const jitter = Math.floor(Math.random() * Math.min(1_500, baseDelay * 0.25));
    return Math.min(maxDelay, baseDelay + jitter);
  }

  private async resolveSecretsForLease(
    run: RunRow,
    runnerKind?: string
  ): Promise<Record<string, string> | undefined> {
    if (runnerKind === "dev" || run.pool.startsWith("dev:")) {
      return undefined;
    }

    const cached = this.pendingSecrets.get(run.run_id);
    if (cached && Object.keys(cached).length > 0) {
      return cached;
    }

    if (!this.env.CATALOG_DB) return undefined;
    try {
      const { results } = await this.env.CATALOG_DB.prepare(
        `SELECT name, ciphertext_b64, iv_b64, allowed_pool_ids_json FROM encrypted_secrets
         WHERE project_id = ? AND environment = ?`
      )
        .bind(run.project_id, run.environment)
        .all<{
          name: string;
          ciphertext_b64: string;
          iv_b64: string;
          allowed_pool_ids_json: string | null;
        }>();

      const { primary, previous } = resolveVaultSecrets(this.env);
      const out: Record<string, string> = {};
      for (const row of results) {
        if (row.allowed_pool_ids_json) {
          const allowed = JSON.parse(row.allowed_pool_ids_json) as string[];
          if (!allowed.includes(run.pool)) continue;
        }
        out[row.name] = await decryptSecretValue(
          row.ciphertext_b64,
          row.iv_b64,
          primary,
          previous
        );
      }
      return Object.keys(out).length > 0 ? out : undefined;
    } catch {
      return undefined;
    }
  }

  private async handleGrantLease(params: {
    runId: string;
    runnerId: string;
    slotId: string;
    runnerArch?: TargetArch;
    runnerKind?: string;
    bundles?: ExecutePayload["bundles"];
  }): Promise<Response> {
    const run = this.getRunRow(params.runId);
    if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
    if (run.status !== "queued") {
      return Response.json({ error: "RUN_NOT_QUEUED", status: run.status }, { status: 409 });
    }
    if (!this.hasConcurrencyCapacity(run)) {
      return Response.json(
        {
          error: "CONCURRENCY_LIMIT_REACHED",
          concurrencyKey: run.concurrency_key,
          queueName: run.queue_name,
        },
        { status: 409 }
      );
    }

    const now = Date.now();
    const attemptId = createAttemptId();
    const leaseId = createLeaseId();
    // Each segment gets a fresh lease. Only failures consume the retry budget.
    const attemptNumber = run.attempt_count + (run.resume_pending ? 0 : 1);
    const managed = isManagedCloudflarePool(run.pool);
    const ackDeadlineMs = now + (managed ? 45_000 : 20_000);
    const leaseUntilMs = now + run.lease_duration_sec * 1000;

    assertRunTransition(run.status, "leased");

    this.ctx.storage.sql.exec(
      `INSERT INTO attempts (
        attempt_id, run_id, attempt_number, runner_id, slot_id, lease_id,
        status, ack_deadline_ms, lease_until_ms, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 'leased', ?, ?, ?, ?)`,
      attemptId,
      run.run_id,
      attemptNumber,
      params.runnerId,
      params.slotId,
      leaseId,
      ackDeadlineMs,
      leaseUntilMs,
      now,
      now
    );

    this.ctx.storage.sql.exec(
      `UPDATE runs
       SET status = 'leased',
           resume_pending = 0,
           attempt_count = ?,
           active_attempt_id = ?,
           active_lease_id = ?,
           active_runner_id = ?,
           active_slot_id = ?,
           next_wakeup_at_ms = ?,
           updated_at_ms = ?
       WHERE run_id = ?`,
      attemptNumber,
      attemptId,
      leaseId,
      params.runnerId,
      params.slotId,
      ackDeadlineMs,
      now,
      run.run_id
    );

    this.publishRun(run.run_id);
    await this.scheduleNextAlarm();

    const stepRows = this.ctx.storage.sql
      .exec<{ step_key: string; output_ref_json: string }>(
        `SELECT step_key, output_ref_json FROM steps WHERE run_id = ?`,
        run.run_id
      )
      .toArray();
    const completedSteps: Record<string, PayloadRef> = Object.create(null);
    const baseUrl = this.env.CONTROL_PLANE_CALLBACK_URL ?? this.callbackOrigin;
    for (const s of stepRows) {
      const step = JSON.parse(s.output_ref_json) as PayloadRef;
      if (step.kind === "r2" && baseUrl) {
        step.presignedGetUrl = await signR2DownloadUrl({
          baseUrl, r2Key: step.r2Key, ttlSec: 600, secret: this.env.JWT_SIGNING_SECRET,
        });
      }
      completedSteps[s.step_key] = step;
    }

    const attemptToken = await signScopedToken(
      {
        sub: params.runnerId,
        scope: "attempt:exec",
        managed,
        ...(run.workflow_clock !== null ? { workflowReleaseId: run.release_id } : {}),
        tenantId: run.tenant_id,
        projectId: run.project_id,
        environment: run.environment,
        runId: run.run_id,
        attemptId,
        leaseId,
        exp: Math.floor((now + (run.timeout_sec + 300) * 1000) / 1000),
      },
      this.env.JWT_SIGNING_SECRET
    );

    let resolvedBundles = params.bundles;
    if (!resolvedBundles && params.runnerKind !== "dev" && run.bundles_json && baseUrl) {
      const stored = JSON.parse(run.bundles_json) as StoredBundlesInfo;
      const arch: TargetArch = params.runnerArch ?? "linux/amd64";
      const dep = stored.depsByArch[arch];
      const codeUrl = await signR2DownloadUrl({
        baseUrl,
        r2Key: stored.codeR2Key,
        ttlSec: 600,
        secret: this.env.JWT_SIGNING_SECRET,
      });
      const depsUrl = dep
        ? await signR2DownloadUrl({
            baseUrl,
            r2Key: dep.r2Key,
            ttlSec: 600,
            secret: this.env.JWT_SIGNING_SECRET,
          })
        : undefined;
      resolvedBundles = {
        codeUrl,
        codeSha256: stored.codeSha256,
        depsUrl,
        depsSha256: dep?.sha256,
      };
    }

    const inputRef = JSON.parse(run.input_ref_json) as PayloadRef;
    if (inputRef.kind === "r2" && !inputRef.presignedGetUrl && baseUrl) {
      inputRef.presignedGetUrl = await signR2DownloadUrl({
        baseUrl,
        r2Key: inputRef.r2Key,
        ttlSec: 600,
        secret: this.env.JWT_SIGNING_SECRET,
      });
    }

    const secrets = await this.resolveSecretsForLease(run, params.runnerKind);

    // Secret retrieval yields to cancellation and lease expiry.
    const current = this.getRunRow(run.run_id);
    if (current?.status !== "leased" || current.active_lease_id !== leaseId) {
      return Response.json({ error: "STALE_LEASE" }, { status: 409 });
    }

    const executePayload: ExecutePayload = {
      runId: run.run_id,
      projectId: run.project_id,
      environment: run.environment,
      taskId: run.task_id,
      releaseId: run.release_id,
      attemptId,
      attemptNumber,
      maxAttempts: run.max_attempts,
      leaseId,
      leaseDurationSec: run.lease_duration_sec,
      timeoutSec: run.timeout_sec,
      slotId: params.slotId,
      idempotencyKey: run.idempotency_key,
      runtimeProfile: run.runtime_profile as RuntimeProfile,
      machine: (run.machine_preset || "basic") as MachinePreset,
      bundles: resolvedBundles,
      input: inputRef,
      attemptToken,
      ...(secrets ? { secrets } : {}),
      completedSteps,
      ...(run.workflow_clock !== null ? { workflowResumes: this.workflowResumes(run.run_id) } : {}),
    };

    return Response.json({ executePayload });
  }

  private async handleAck(params: {
    runId: string;
    attemptId: string;
    leaseId: string;
  }): Promise<Response> {
    const run = this.getRunRow(params.runId);
    if (!run) return Response.json({ accepted: false, reason: "run_not_found" }, { status: 404 });

    if (run.active_attempt_id !== params.attemptId || run.active_lease_id !== params.leaseId) {
      return Response.json({ accepted: false, reason: "stale_lease" }, { status: 409 });
    }
    if (run.status === "running") {
      return Response.json({ accepted: true, deduplicated: true });
    }
    if (run.status !== "leased") {
      return Response.json(
        { accepted: false, reason: `invalid_status:${run.status}` },
        { status: 409 }
      );
    }

    const now = Date.now();
    const leaseUntilMs = now + run.lease_duration_sec * 1000;
    assertRunTransition(run.status, "running");

    this.ctx.storage.sql.exec(
      `UPDATE attempts SET status = 'running', lease_until_ms = ?, updated_at_ms = ? WHERE attempt_id = ?`,
      leaseUntilMs,
      now,
      params.attemptId
    );
    this.ctx.storage.sql.exec(
      `UPDATE runs SET status = 'running', next_wakeup_at_ms = ?, updated_at_ms = ? WHERE run_id = ?`,
      leaseUntilMs + run.disconnect_grace_sec * 1000,
      now,
      run.run_id
    );

    this.publishRun(run.run_id);
    await this.scheduleNextAlarm();
    return Response.json({ accepted: true, leaseUntilMs });
  }

  private async handleHeartbeatBatch(leases: LeaseHeartbeatItem[]): Promise<Response> {
    const now = Date.now();
    const results: Array<{
      runId: string;
      attemptId: string;
      leaseId: string;
      valid: boolean;
      leaseUntilMs?: number;
      shouldCancel: boolean;
    }> = [];

    for (const item of leases) {
      const run = this.getRunRow(item.runId);
      if (
        !run ||
        run.active_attempt_id !== item.attemptId ||
        run.active_lease_id !== item.leaseId ||
        run.status === "cancelling" ||
        (run.status !== "running" && run.status !== "leased")
      ) {
        results.push({
          runId: item.runId,
          attemptId: item.attemptId,
          leaseId: item.leaseId,
          valid: false,
          shouldCancel: true,
        });
        continue;
      }

      const leaseUntilMs = now + run.lease_duration_sec * 1000;
      this.ctx.storage.sql.exec(
        `UPDATE attempts
         SET status = 'running',
             lease_until_ms = ?,
             progress_pct = COALESCE(?, progress_pct),
             progress_message = COALESCE(?, progress_message),
             updated_at_ms = ?
         WHERE attempt_id = ?`,
        leaseUntilMs,
        item.progressPct ?? null,
        item.progressMessage ?? null,
        now,
        item.attemptId
      );
      this.ctx.storage.sql.exec(
        `UPDATE runs
         SET status = 'running',
             next_wakeup_at_ms = ?,
             updated_at_ms = ?
         WHERE run_id = ?`,
        leaseUntilMs + run.disconnect_grace_sec * 1000,
        now,
        run.run_id
      );

      if (run.status === "leased") this.publishRun(run.run_id);
      results.push({
        runId: item.runId,
        attemptId: item.attemptId,
        leaseId: item.leaseId,
        valid: true,
        leaseUntilMs,
        shouldCancel: false,
      });
    }

    await this.scheduleNextAlarm();
    return Response.json({ results });
  }

  private checkedOutput(run: RunRow, attemptId: string, output: PayloadRef): PayloadRef | null {
    const parsed = PayloadRefSchema.safeParse(output);
    if (!parsed.success) return null;
    if (parsed.data.kind === "inline") return parsed.data;
    const prefix = `tenants/${run.tenant_id}/projects/${run.project_id}/runs/${run.run_id}/attempts/${attemptId}/`;
    const { r2Key, sha256, sizeBytes } = parsed.data;
    const file = r2Key.slice(prefix.length);
    if (!r2Key.startsWith(prefix) || !/^[a-zA-Z0-9._-]+$/.test(file) || file === "." || file === "..") return null;
    // A signed URL is temporary transport data, never part of the saved result.
    return { kind: "r2", r2Key, sha256, sizeBytes };
  }

  private async handleStepCommit(params: {
    runId: string;
    attemptId: string;
    leaseId: string;
    stepKey: string;
    output: PayloadRef;
  }): Promise<Response> {
    const run = this.getRunRow(params.runId);
    if (
      !run ||
      run.active_attempt_id !== params.attemptId ||
      run.active_lease_id !== params.leaseId ||
      (run.status !== "running" && run.status !== "leased")
    ) {
      return Response.json({ accepted: false, reason: "stale_lease" }, { status: 409 });
    }

    const output = this.checkedOutput(run, params.attemptId, params.output);
    if (!output) return Response.json({ accepted: false, reason: "invalid_output" }, { status: 400 });
    const encoded = JSON.stringify(output);
    const existing = this.ctx.storage.sql.exec<{ output_ref_json: string }>(
      "SELECT output_ref_json FROM steps WHERE run_id = ? AND step_key = ?", params.runId, params.stepKey
    ).toArray()[0];
    if (existing) {
      if (existing.output_ref_json !== encoded) {
        return Response.json({ accepted: false, reason: "step_conflict" }, { status: 409 });
      }
      return Response.json({ accepted: true, deduplicated: true });
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO steps (run_id, step_key, output_ref_json, committed_at_ms)
       VALUES (?, ?, ?, ?)`,
      params.runId,
      params.stepKey,
      encoded,
      Date.now()
    );
    return Response.json({ accepted: true });
  }

  private pendingWait(runId: string): WorkflowWait | undefined {
    const row = this.ctx.storage.sql.exec<{ wait_json: string }>(
      "SELECT wait_json FROM workflow_waits WHERE run_id = ? AND outcome IS NULL", runId
    ).toArray()[0];
    return row ? JSON.parse(row.wait_json) as WorkflowWait : undefined;
  }

  private workflowResumes(runId: string): Record<string, WorkflowResume> {
    const history: Record<string, WorkflowResume> = Object.create(null);
    const rows = this.ctx.storage.sql.exec<{
      wait_json: string; outcome: WorkflowResume["outcome"]; data_json: string | null;
    }>(
      `SELECT w.wait_json, w.outcome, e.data_json FROM workflow_waits w
       LEFT JOIN workflow_events e ON e.run_id = w.run_id AND e.consumed_by = w.wait_key
       WHERE w.run_id = ? AND w.outcome IS NOT NULL`, runId
    );
    for (const row of rows) {
      const wait = JSON.parse(row.wait_json) as WorkflowWait;
      history[wait.key] = {
        wait, outcome: row.outcome,
        ...(row.data_json !== null ? { data: JSON.parse(row.data_json) } : {}),
      };
    }
    return history;
  }

  // Only called within a synchronous SQLite turn. The alarm is the durable
  // dispatch fallback, including when a Worker exits before any push can run.
  private resolveWait(runId: string, wait: WorkflowWait, now: number, outcome: WorkflowResume["outcome"]): void {
    const sql = this.ctx.storage.sql;
    if (this.getRunRow(runId)?.status !== "waiting") return;
    if (wait.kind === "event" && outcome === "ready") {
      const consumed = sql.exec(
        `UPDATE workflow_events SET consumed_by = ? WHERE rowid = (
           SELECT rowid FROM workflow_events WHERE run_id = ? AND name = ? AND consumed_by IS NULL AND ignored = 0
             AND (? = 0 OR data_json IN ('true', 'false'))
           ORDER BY rowid LIMIT 1
         )`, wait.key, runId, wait.name, wait.approval ? 1 : 0
      );
      if (!consumed.rowsWritten) return;
    }
    sql.exec(
      "UPDATE workflow_waits SET outcome = ? WHERE run_id = ? AND wait_key = ? AND outcome IS NULL",
      outcome, runId, wait.key
    );
    assertRunTransition("waiting", "queued");
    sql.exec(
      `UPDATE runs SET status = 'queued', next_wakeup_at_ms = ?, updated_at_ms = ? WHERE run_id = ?`,
      now, now, runId
    );
    this.publishRun(runId);
  }

  private async suspendWorkflow(run: RunRow, attemptId: string, leaseId: string, wait: WorkflowWait): Promise<Response> {
    const sql = this.ctx.storage.sql;
    const runId = run.run_id;
    const previous = sql.exec<{ attempt_id: string; wait_json: string }>(
      "SELECT attempt_id, wait_json FROM workflow_waits WHERE run_id = ? AND wait_key = ?", runId, wait.key
    ).toArray()[0];
    const encoded = JSON.stringify(wait);
    if (previous?.attempt_id === attemptId && previous.wait_json === encoded &&
        sql.exec("SELECT 1 FROM attempts WHERE attempt_id = ? AND lease_id = ? AND status = 'suspended'",
          attemptId, leaseId).toArray().length) {
      return Response.json({ accepted: true, deduplicated: true, status: run.status });
    }
    if (run.status !== "running" || run.active_attempt_id !== attemptId || run.active_lease_id !== leaseId) {
      return Response.json({ accepted: false, reason: "stale_lease_or_cancelled" }, { status: 409 });
    }
    if (previous) return Response.json({ accepted: false, reason: "wait_key_conflict" }, { status: 409 });
    const child = wait.kind === "child" ? this.getRunRow(wait.runId) : undefined;
    if (wait.kind === "child" && (!child || child.parent_run_id !== runId || child.release_id !== run.release_id)) {
      return Response.json({ accepted: false, reason: "child_not_found" }, { status: 409 });
    }
    const now = Date.now();
    const deadline = wait.kind === "sleep" ? wait.untilMs
      : wait.kind === "event" && wait.timeoutMs !== undefined ? now + wait.timeoutMs : null;
    assertRunTransition(run.status, "waiting");
    this.ctx.storage.transactionSync(() => {
      sql.exec(
        "INSERT INTO workflow_waits (run_id, wait_key, wait_json, attempt_id) VALUES (?, ?, ?, ?)",
        runId, wait.key, encoded, attemptId
      );
      sql.exec("UPDATE attempts SET status = 'suspended', updated_at_ms = ? WHERE attempt_id = ?", now, attemptId);
      sql.exec(
        `UPDATE runs SET status = 'waiting', resume_pending = 1, error_json = NULL,
         active_attempt_id = NULL, active_lease_id = NULL, active_runner_id = NULL, active_slot_id = NULL,
         next_wakeup_at_ms = ?, updated_at_ms = ? WHERE run_id = ?`, deadline, now, runId
      );
      this.publishRun(runId);
      // An event can arrive before subscription, including while the runner
      // is committing the step. A fast child can also finish in this window.
      if (wait.kind === "event" || (child && isTerminalRunStatus(child.status)) ||
          (wait.kind === "sleep" && wait.untilMs <= now)) {
        this.resolveWait(runId, wait, now, "ready");
      }
    });
    this.pendingSecrets.delete(runId);
    const status = this.getRunRow(runId)!.status;
    await this.scheduleNextAlarm();
    this.ctx.waitUntil(this.releaseNextWaiters(run.concurrency_key, run.queue_name));
    return Response.json({ accepted: true, status });
  }

  private async handleWorkflowEvent(runId: string, event: WorkflowEventRequest): Promise<Response> {
    const run = this.getRunRow(runId);
    if (!run) return Response.json({ error: "RUN_NOT_FOUND" }, { status: 404 });
    if (run.workflow_clock === null) return Response.json({ error: "NOT_A_WORKFLOW" }, { status: 409 });
    const sql = this.ctx.storage.sql;
    const encoded = JSON.stringify(event.data);
    const targetKey = event.waitKey ?? null;
    const previous = sql.exec<{ name: string; data_json: string; target_key: string | null; ignored: number }>(
      "SELECT name, data_json, target_key, ignored FROM workflow_events WHERE run_id = ? AND idempotency_key = ?",
      runId, event.idempotencyKey
    ).toArray()[0];
    if (previous) {
      if (previous.name !== event.name || previous.data_json !== encoded || previous.target_key !== targetKey) {
        return Response.json({ error: "IDEMPOTENCY_CONFLICT" }, { status: 409 });
      }
      return Response.json({ accepted: !previous.ignored, deduplicated: true, status: run.status });
    }
    if (isTerminalRunStatus(run.status) || run.status === "cancelling") {
      return Response.json({ accepted: false, deduplicated: false, status: run.status });
    }
    const now = Date.now();
    const wait = run.status === "waiting" ? this.pendingWait(runId) : undefined;
    const matches = wait?.kind === "event" && wait.name === event.name;
    if (targetKey !== null && (!matches || wait.key !== targetKey)) {
      return Response.json({ accepted: false, deduplicated: false, status: run.status });
    }
    if (matches && wait.approval && typeof event.data !== "boolean") {
      return Response.json({ error: "APPROVAL_REQUIRES_BOOLEAN" }, { status: 400 });
    }
    const expired = matches && run.next_wakeup_at_ms !== null && run.next_wakeup_at_ms <= now;
    this.ctx.storage.transactionSync(() => {
      // Remember a rejected late delivery too. A transport retry must never
      // become an early delivery for another occurrence of the same event.
      sql.exec(
        `INSERT INTO workflow_events (run_id, idempotency_key, name, data_json, target_key, ignored)
         VALUES (?, ?, ?, ?, ?, ?)`,
        runId, event.idempotencyKey, event.name, encoded, targetKey, expired ? 1 : 0
      );
      if (matches) this.resolveWait(runId, wait, now, expired ? "timeout" : "ready");
    });
    const status = this.getRunRow(runId)!.status;
    if (matches) await this.scheduleNextAlarm();
    return Response.json({ accepted: !expired, deduplicated: false, status });
  }

  private async handleComplete(params: {
    runId: string;
    attemptId: string;
    leaseId: string;
    ok: boolean;
    suspend?: WorkflowWait;
    continueAsNew?: WorkflowContinueAsNew;
    output?: PayloadRef;
    error?: StructuredTaskError;
  }): Promise<Response> {
    const run = this.getRunRow(params.runId);
    if (!run) {
      return Response.json({ accepted: false, reason: "run_not_found" }, { status: 404 });
    }

    if (params.suspend !== undefined) {
      const wait = WorkflowWaitSchema.safeParse(params.suspend);
      if (run.workflow_clock === null || !params.ok || params.output || params.error || !wait.success) {
        return Response.json({ accepted: false, reason: "invalid_suspension" }, { status: 400 });
      }
      return this.suspendWorkflow(run, params.attemptId, params.leaseId, wait.data);
    }

    if (params.continueAsNew !== undefined) {
      const parsedContinue = WorkflowContinueAsNewSchema.safeParse(params.continueAsNew);
      if (run.workflow_clock === null || !params.ok || params.error || !parsedContinue.success) {
        return Response.json({ accepted: false, reason: "invalid_continue_as_new" }, { status: 400 });
      }
      const checkedInput = this.checkedOutput(run, params.attemptId, parsedContinue.data.input);
      if (!checkedInput) {
        return Response.json({ accepted: false, reason: "invalid_continue_input" }, { status: 400 });
      }
      if (
        run.status === "succeeded" &&
        run.active_attempt_id === params.attemptId &&
        run.active_lease_id === params.leaseId
      ) {
        return Response.json({
          accepted: true,
          deduplicated: true,
          status: "succeeded",
          idleHintSec: this.computeManagedIdleHintSec(),
        });
      }
      if (
        run.active_attempt_id !== params.attemptId ||
        run.active_lease_id !== params.leaseId ||
        run.status !== "running"
      ) {
        return Response.json(
          { accepted: false, reason: "stale_lease_or_cancelled", currentStatus: run.status },
          { status: 409 }
        );
      }

      const now = Date.now();
      const delayMs = parsedContinue.data.delayMs ?? 0;
      const serializedInput = JSON.stringify(checkedInput);
      const nextInputHash = await sha256Hex(serializedInput);
      const shardId = parseRunId(run.run_id).shardId;
      const contRes = await this.handleEnqueue({
        tenantId: run.tenant_id,
        projectId: run.project_id,
        environment: run.environment,
        shardId,
        taskId: run.task_id,
        workflow: true,
        releaseId: run.release_id,
        releaseReady: true,
        pool: run.pool,
        runtimeProfile: run.runtime_profile as RuntimeProfile,
        machinePreset: (run.machine_preset || "basic") as MachinePreset,
        requiredCaps: parseTagsJson(run.required_caps_json),
        queueName: run.queue_name,
        queueConcurrencyLimit: run.queue_concurrency_limit,
        concurrencyKey: run.concurrency_key,
        concurrencyLimit: run.concurrency_limit,
        tags: parseTagsJson(run.tags_json),
        parentRunId: run.run_id,
        scheduleId: run.schedule_id,
        bundles: run.bundles_json ? (JSON.parse(run.bundles_json) as StoredBundlesInfo) : null,
        idempotencyKey: `continue:${run.run_id}`,
        inputHash: nextInputHash,
        inputRef: checkedInput,
        maxAttempts: run.max_attempts,
        retryBackoff: run.retry_backoff === "fixed" ? "fixed" : "exponential",
        retryFactor: run.retry_factor,
        retryInitialDelayMs: run.retry_initial_delay_ms,
        retryMaxDelayMs: run.retry_max_delay_ms,
        retryRandomize: run.retry_randomize !== 0,
        timeoutSec: run.timeout_sec,
        leaseDurationSec: run.lease_duration_sec,
        disconnectGraceSec: run.disconnect_grace_sec,
        scheduledForMs: delayMs > 0 ? now + delayMs : null,
        releaseWaitTimeoutSec: 60,
        primaryRegion: run.primary_region,
        callbackOrigin: this.env.CONTROL_PLANE_CALLBACK_URL ?? this.callbackOrigin ?? undefined,
        secrets: this.pendingSecrets.get(run.run_id),
      });
      const contBody = (await contRes.json().catch(() => null)) as { runId?: string } | null;
      const continuedAsNewRunId = contBody?.runId ?? null;
      const outJson = { continuedAsNewRunId };
      const outRef: PayloadRef = {
        kind: "inline",
        json: outJson,
        sizeBytes: new TextEncoder().encode(JSON.stringify(outJson)).byteLength,
      };
      assertRunTransition(run.status, "succeeded");
      this.ctx.storage.sql.exec(
        `UPDATE attempts SET status = 'succeeded', updated_at_ms = ? WHERE attempt_id = ?`,
        now,
        params.attemptId
      );
      this.ctx.storage.sql.exec(
        `UPDATE runs
         SET status = 'succeeded',
             output_ref_json = ?,
             error_json = NULL,
             next_wakeup_at_ms = NULL,
             updated_at_ms = ?
         WHERE run_id = ?`,
        JSON.stringify(outRef),
        now,
        run.run_id
      );
      this.publishRun(run.run_id, "run.succeeded");
      await this.scheduleNextAlarm();
      this.ctx.waitUntil(this.releaseNextWaiters(run.concurrency_key, run.queue_name));
      return Response.json({
        accepted: true,
        status: "succeeded",
        continuedAsNewRunId,
        idleHintSec: this.computeManagedIdleHintSec(),
      });
    }

    if (
      run.status === (params.ok ? "succeeded" : "failed") &&
      run.active_attempt_id === params.attemptId &&
      run.active_lease_id === params.leaseId &&
      this.ctx.storage.sql.exec<{ status: string }>(
        "SELECT status FROM attempts WHERE attempt_id = ?", params.attemptId
      ).toArray()[0]?.status === run.status
    ) {
      return Response.json({ accepted: true, deduplicated: true, status: run.status });
    }

    if (
      run.active_attempt_id !== params.attemptId ||
      run.active_lease_id !== params.leaseId ||
      (run.status !== "running" && !(run.status === "leased" && !params.ok))
    ) {
      return Response.json(
        { accepted: false, reason: "stale_lease_or_cancelled", currentStatus: run.status },
        { status: 409 }
      );
    }

    const now = Date.now();
    if (params.ok) {
      const output = params.output === undefined ? null : this.checkedOutput(run, params.attemptId, params.output);
      if (params.output !== undefined && !output) {
        return Response.json({ accepted: false, reason: "invalid_output" }, { status: 400 });
      }
      assertRunTransition(run.status, "succeeded");
      this.ctx.storage.sql.exec(
        `UPDATE attempts SET status = 'succeeded', updated_at_ms = ? WHERE attempt_id = ?`,
        now,
        params.attemptId
      );
      this.ctx.storage.sql.exec(
        `UPDATE runs
         SET status = 'succeeded',
             output_ref_json = ?,
             error_json = NULL,
             next_wakeup_at_ms = NULL,
             updated_at_ms = ?
         WHERE run_id = ?`,
        output ? JSON.stringify(output) : null,
        now,
        run.run_id
      );

      this.publishRun(run.run_id, "run.succeeded");
      if (run.schedule_id) {
        await this.notifyScheduleOutcome(run, true);
      }

      await this.scheduleNextAlarm();
      this.ctx.waitUntil(this.releaseNextWaiters(run.concurrency_key, run.queue_name));
      return Response.json({
        accepted: true,
        status: "succeeded",
        idleHintSec: this.computeManagedIdleHintSec(),
      });
    }

    const errObj: StructuredTaskError = params.error ?? {
      code: "TASK_FAILED",
      message: "Task failed without structured error",
      retryable: true,
    };
    const canRetry = errObj.retryable && run.attempt_count < run.max_attempts;

    this.ctx.storage.sql.exec(
      `UPDATE attempts SET status = 'failed', error_json = ?, updated_at_ms = ? WHERE attempt_id = ?`,
      JSON.stringify(errObj),
      now,
      params.attemptId
    );

    if (canRetry) {
      assertRunTransition(run.status, "retry_wait");
      const explicitRetryMs =
        typeof errObj.retryAtMs === "number" && Number.isFinite(errObj.retryAtMs)
          ? Math.min(now + 7 * 86_400_000, Math.max(now + 50, errObj.retryAtMs))
          : null;
      const nextRetryMs = explicitRetryMs ?? now + this.computeRetryDelayMs(run);

      this.ctx.storage.sql.exec(
        `UPDATE runs
         SET status = 'retry_wait',
             error_json = ?,
             active_attempt_id = NULL,
             active_lease_id = NULL,
             active_runner_id = NULL,
             active_slot_id = NULL,
             next_wakeup_at_ms = ?,
             updated_at_ms = ?
         WHERE run_id = ?`,
        JSON.stringify(errObj),
        nextRetryMs,
        now,
        run.run_id
      );

      this.publishRun(run.run_id);
      await this.scheduleNextAlarm();
      this.ctx.waitUntil(this.releaseNextWaiters(run.concurrency_key, run.queue_name));
      return Response.json({
        accepted: true,
        status: "retry_wait",
        nextRetryMs,
        idleHintSec: this.computeManagedIdleHintSec(),
      });
    }

    assertRunTransition(run.status, "failed");
    this.ctx.storage.sql.exec(
      `UPDATE runs
       SET status = 'failed',
           error_json = ?,
           next_wakeup_at_ms = NULL,
           updated_at_ms = ?
       WHERE run_id = ?`,
      JSON.stringify(errObj),
      now,
      run.run_id
    );

    this.publishRun(run.run_id, "run.dlq");
    if (run.schedule_id) {
      await this.notifyScheduleOutcome(run, false);
    }

    await this.scheduleNextAlarm();
    this.ctx.waitUntil(this.releaseNextWaiters(run.concurrency_key, run.queue_name));
    return Response.json({
      accepted: true,
      status: "failed",
      idleHintSec: this.computeManagedIdleHintSec(),
    });
  }

  private async handleCancel(runId: string): Promise<Response> {
    const run = this.getRunRow(runId);
    if (!run) return Response.json({ error: "Run not found" }, { status: 404 });
    if (isTerminalRunStatus(run.status)) {
      return Response.json({ runId, status: run.status, alreadyTerminal: true });
    }

    const now = Date.now();
    if (run.status === "cancelling") {
      return Response.json({ runId, status: "cancelling" });
    }
    if (run.status === "leased" || run.status === "running") {
      assertRunTransition(run.status, "cancelling");
      this.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'cancelling', next_wakeup_at_ms = ?, updated_at_ms = ? WHERE run_id = ?`,
        now + 10_000,
        now,
        runId
      );

      this.publishRun(runId);
      if (run.active_attempt_id && run.active_lease_id) {
        const attemptId = run.active_attempt_id;
        const leaseId = run.active_lease_id;
        if (!isManagedCloudflarePool(run.pool)) {
          const poolId = this.env.POOL_DO.idFromName(run.pool);
          const poolStub = this.env.POOL_DO.get(poolId);
          this.ctx.waitUntil(
            poolStub.fetch("https://pool.internal/cancel", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ runId, attemptId, leaseId }),
            })
          );
        } else if (run.active_runner_id === "cf-worker-executor" && this.env.WORKER_EXECUTOR) {
          this.ctx.waitUntil(
            this.env.WORKER_EXECUTOR.fetch("https://worker-executor.internal/cancel", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ attemptId, leaseId }),
            }).then(async response => {
              if (!response.ok) return;
              const result = await response.json<{ terminated?: boolean }>().catch(() => null);
              if (result?.terminated === true) {
                await this.handleCancelConfirmed(runId, attemptId, leaseId);
              }
            }, () => {})
          );
        } else if (run.active_runner_id) {
          const instances = instanceNamespace(this.env, run.active_runner_id);
          const instStub = instances.get(instances.idFromName(run.active_runner_id));
          this.ctx.waitUntil(
            instStub.fetch("https://instance.internal/cancel", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ attemptId, leaseId }),
            }).then(async response => {
              if (!response.ok) return;
              const result = await response.json<{ terminated?: boolean }>().catch(() => null);
              if (result?.terminated === true) {
                await this.handleCancelConfirmed(runId, attemptId, leaseId);
              }
            }, () => {
              // No confirmation. The cancellation alarm remains armed.
            })
          );
        }
      }

      await this.scheduleNextAlarm();
      return Response.json({ runId, status: "cancelling" });
    }

    assertRunTransition(run.status, "cancelled");
    this.ctx.storage.sql.exec(
      `UPDATE runs SET status = 'cancelled', next_wakeup_at_ms = NULL, updated_at_ms = ? WHERE run_id = ?`,
      now,
      runId
    );
    this.publishRun(run.run_id, "run.cancelled");
    await this.scheduleNextAlarm();
    this.ctx.waitUntil(this.releaseNextWaiters(run.concurrency_key, run.queue_name));
    return Response.json({ runId, status: "cancelled" });
  }

  private async handleCancelConfirmed(
    runId: string,
    attemptId: string,
    leaseId: string
  ): Promise<Response> {
    const run = this.getRunRow(runId);
    if (!run) return Response.json({ accepted: false }, { status: 404 });
    if (
      run.status === "cancelling" &&
      run.active_attempt_id === attemptId &&
      run.active_lease_id === leaseId
    ) {
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `UPDATE attempts SET status = 'cancelled', updated_at_ms = ? WHERE attempt_id = ?`,
        now,
        attemptId
      );
      this.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'cancelled', next_wakeup_at_ms = NULL, updated_at_ms = ? WHERE run_id = ?`,
        now,
        runId
      );
      this.publishRun(run.run_id, "run.cancelled");
      await this.scheduleNextAlarm();
      this.ctx.waitUntil(this.releaseNextWaiters(run.concurrency_key, run.queue_name));
      return Response.json({ accepted: true, status: "cancelled" });
    }
    return Response.json({ accepted: false, status: run.status });
  }

  private async handleReleaseNotification(
    releaseId: string,
    ready: boolean,
    failureReason?: string
  ): Promise<Response> {
    const now = Date.now();
    const limit = 100;
    const waiting = this.ctx.storage.sql.exec<Pick<RunRow, "run_id" | "scheduled_for_ms">>(
      `SELECT run_id, scheduled_for_ms FROM runs
       WHERE release_id = ? AND status = 'waiting_release' LIMIT ?`, releaseId, limit + 1
    ).toArray();
    const hasMore = waiting.length > limit;
    if (hasMore) waiting.pop();

    for (const run of waiting) {
      if (ready) {
        const nextStatus: RunStatus =
          run.scheduled_for_ms && run.scheduled_for_ms > now ? "scheduled" : "queued";
        this.ctx.storage.sql.exec(
          `UPDATE runs SET status = ?, next_wakeup_at_ms = ?, updated_at_ms = ? WHERE run_id = ?`,
          nextStatus,
          nextStatus === "scheduled" ? run.scheduled_for_ms : now + 30_000,
          now,
          run.run_id
        );
        this.publishRun(run.run_id);
        if (nextStatus === "queued") {
          this.ctx.waitUntil(this.dispatchQueuedRun(run.run_id));
        }
      } else {
        const err: StructuredTaskError = {
          code: "RELEASE_BUILD_FAILED",
          message: failureReason ?? `Release ${releaseId} failed readiness verification`,
          retryable: false,
        };
        this.ctx.storage.sql.exec(
          `UPDATE runs SET status = 'failed', error_json = ?, next_wakeup_at_ms = NULL, updated_at_ms = ? WHERE run_id = ?`,
          JSON.stringify(err),
          now,
          run.run_id
        );
        this.publishRun(run.run_id, "run.failed");
      }
    }

    await this.scheduleNextAlarm();
    return Response.json({ updated: waiting.length, hasMore });
  }

  private runDiagnostics(run: RunRow) {
    const attempts = this.ctx.storage.sql.exec(
      `SELECT attempt_number AS number, status, progress_pct AS progress,
              created_at_ms AS startedAtMs, updated_at_ms AS updatedAtMs
         FROM attempts WHERE run_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT 10`, run.run_id
    ).toArray();
    return {
      attempts,
      nextWakeupAtMs: run.next_wakeup_at_ms,
      blockingLimit: run.status === "queued" ? this.blockingLimit(run) : null,
      concurrencyLimit: run.concurrency_limit,
      queueLimit: run.queue_concurrency_limit,
    };
  }

  private async handleWaitRun(
    runId: string,
    timeoutMs: number,
    parentRunId: string | null,
    signal?: AbortSignal
  ): Promise<Response> {
    const initial = this.getRunRow(runId);
    if (!initial) return Response.json({ error: "Run not found" }, { status: 404 });
    if (parentRunId && initial.parent_run_id !== parentRunId) {
      return Response.json({ error: "CHILD_RUN_NOT_FOUND" }, { status: 404 });
    }
    if (isTerminalRunStatus(initial.status)) {
      return this.handleGetRun(runId, false);
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        const set = this.terminalWaiters.get(runId);
        if (set) {
          set.delete(finish);
          if (set.size === 0) this.terminalWaiters.delete(runId);
        }
        resolve();
      };
      let set = this.terminalWaiters.get(runId);
      if (!set) {
        set = new Set();
        this.terminalWaiters.set(runId, set);
      }
      set.add(finish);
      const timer = setTimeout(finish, timeoutMs);
      if (signal) {
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener("abort", finish, { once: true });
      }
    });

    return this.handleGetRun(runId, false);
  }

  private async handleGetRun(runId: string, diagnostics = false): Promise<Response> {
    const run = this.getRunRow(runId);
    if (!run) return Response.json({ error: "Run not found" }, { status: 404 });

    let output: PayloadRef | null = run.output_ref_json
      ? (JSON.parse(run.output_ref_json) as PayloadRef)
      : null;

    const baseUrl = this.env.CONTROL_PLANE_CALLBACK_URL ?? this.callbackOrigin;
    if (output && output.kind === "r2" && baseUrl) {
      output = {
        ...output,
        presignedGetUrl: await signR2DownloadUrl({
          baseUrl,
          r2Key: output.r2Key,
          ttlSec: 600,
          secret: this.env.JWT_SIGNING_SECRET,
        }),
      };
    }

    const detail: RunDetail = {
      ...(run.workflow_clock !== null ? { workflow: true } : {}),
      ...(run.status === "waiting"
        ? { waitingFor: this.pendingWait(run.run_id), waitDeadlineMs: run.next_wakeup_at_ms } : {}),
      runId: run.run_id,
      projectId: run.project_id,
      environment: run.environment,
      taskId: run.task_id,
      releaseId: run.release_id,
      status: run.status,
      attemptCount: run.attempt_count,
      maxAttempts: run.max_attempts,
      pool: run.pool,
      queueName: run.queue_name,
      concurrencyKey: run.concurrency_key,
      tags: parseTagsJson(run.tags_json),
      parentRunId: run.parent_run_id,
      createdAtMs: run.created_at_ms,
      updatedAtMs: run.updated_at_ms,
      scheduledForMs: run.scheduled_for_ms,
      output,
      error: run.error_json ? (JSON.parse(run.error_json) as StructuredTaskError) : null,
    };
    return Response.json({
      ...detail,
      ...(run.replayed_from ? { replayedFrom: run.replayed_from } : {}),
      ...(diagnostics ? { diagnostics: this.runDiagnostics(run) } : {}),
    });
  }

  private handleCountReleaseRefs(releaseId: string): Response {
    const row = this.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM runs
         WHERE release_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')`,
        releaseId
      )
      .toArray()[0];
    return Response.json({ releaseId, activeRefCount: row?.cnt ?? 0 });
  }

  private async processDueRun(run: RunRow, now: number): Promise<void> {
    if (run.status === "waiting") {
      const wait = this.pendingWait(run.run_id);
      if (wait) this.resolveWait(run.run_id, wait, now, wait.kind === "event" ? "timeout" : "ready");
      return;
    }

    if (run.status === "waiting_release") {
      const err: StructuredTaskError = {
        code: "RELEASE_WAIT_TIMEOUT",
        message: `Release ${run.release_id} did not become ready within wait window`,
        retryable: false,
      };
      this.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'failed', error_json = ?, next_wakeup_at_ms = NULL, updated_at_ms = ? WHERE run_id = ?`,
        JSON.stringify(err),
        now,
        run.run_id
      );
      this.publishRun(run.run_id, "run.failed");
      return;
    }

    if (run.status === "scheduled" || run.status === "retry_wait") {
      this.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'queued', ticket_seq = ticket_seq + 1, next_wakeup_at_ms = ?, updated_at_ms = ? WHERE run_id = ?`,
        now + 30_000,
        now,
        run.run_id
      );
      this.publishRun(run.run_id);
      await this.dispatchQueuedRun(run.run_id);
      return;
    }

    if (run.status === "queued") {
      this.ctx.storage.sql.exec(
        `UPDATE runs SET next_wakeup_at_ms = ?, updated_at_ms = ? WHERE run_id = ?`,
        now + 30_000,
        now,
        run.run_id
      );
      await this.dispatchQueuedRun(run.run_id);
      return;
    }

    if (run.status === "cancelling" && run.active_attempt_id && run.active_lease_id) {
      await this.handleCancelConfirmed(run.run_id, run.active_attempt_id, run.active_lease_id);
      return;
    }

    if (run.status === "leased" || run.status === "running") {
      const attemptStatus = run.status === "leased" ? "ack_timeout" : "lease_expired";
      if (run.active_attempt_id) {
        this.ctx.storage.sql.exec(
          `UPDATE attempts SET status = ?, updated_at_ms = ? WHERE attempt_id = ?`,
          attemptStatus,
          now,
          run.active_attempt_id
        );
      }

      if (run.attempt_count < run.max_attempts) {
        const delayMs = this.computeRetryDelayMs(run);
        this.ctx.storage.sql.exec(
          `UPDATE runs
           SET status = 'retry_wait',
               active_attempt_id = NULL,
               active_lease_id = NULL,
               active_runner_id = NULL,
               active_slot_id = NULL,
               next_wakeup_at_ms = ?,
               updated_at_ms = ?
           WHERE run_id = ?`,
          now + delayMs,
          now,
          run.run_id
        );
        this.publishRun(run.run_id);
        await this.releaseNextWaiters(run.concurrency_key, run.queue_name);
      } else {
        const err: StructuredTaskError = {
          code: attemptStatus.toUpperCase(),
          message: `Attempt failed due to ${attemptStatus} and maxAttempts (${run.max_attempts}) reached`,
          retryable: false,
        };
        this.ctx.storage.sql.exec(
          `UPDATE runs SET status = 'failed', error_json = ?, next_wakeup_at_ms = NULL, updated_at_ms = ? WHERE run_id = ?`,
          JSON.stringify(err),
          now,
          run.run_id
        );
        this.publishRun(run.run_id, "run.dlq");
        if (run.schedule_id) {
          await this.notifyScheduleOutcome(run, false);
        }
        await this.releaseNextWaiters(run.concurrency_key, run.queue_name);
      }
    }
  }

  /**
   * Computes an adaptive idle timeout (seconds) for Managed Cloudflare Containers:
   * - If other managed Container work is queued or due within DEFAULT_SLEEP_AFTER_SEC, keep warm.
   * - Otherwise sleep aggressively (`ADAPTIVE_IDLE_SLEEP_SEC`, default 10s) to stop billing immediately!
   */
  private computeManagedIdleHintSec(): number {
    const defaultSec = Math.max(15, Number(this.env.DEFAULT_SLEEP_AFTER_SEC || "60"));
    const fastSec = Math.max(5, Math.min(defaultSec, Number(this.env.ADAPTIVE_IDLE_SLEEP_SEC || "10")));
    const horizonMs = Date.now() + defaultSec * 1_000;
    const sql = this.ctx.storage.sql;

    const queuedContainer = sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM runs
       WHERE pool IN ('cloudflare', 'worker')
         AND runtime_profile != 'worker'
         AND status = 'queued'`
    ).one().n;
    if (queuedContainer > 0) return defaultSec;

    const upcomingContainer = sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM runs
       WHERE pool IN ('cloudflare', 'worker')
         AND runtime_profile != 'worker'
         AND status IN ('scheduled', 'retry_wait')
         AND next_wakeup_at_ms IS NOT NULL
         AND next_wakeup_at_ms <= ?`,
      horizonMs
    ).one().n;
    if (upcomingContainer > 0) return defaultSec;

    const upcomingSchedule = sql.exec<{ n: number }>(
      `SELECT COUNT(*) AS n FROM schedules
       WHERE enabled = 1
         AND pool IN ('cloudflare', 'worker')
         AND runtime_profile != 'worker'
         AND next_fire_ms IS NOT NULL
         AND next_fire_ms <= ?`,
      horizonMs
    ).one().n;
    if (upcomingSchedule > 0) return defaultSec;

    return fastSec;
  }

  private async notifyScheduleOutcome(run: RunRow, ok: boolean): Promise<void> {
    if (!run.schedule_id) return;
    const shardId = parseRunId(run.run_id).shardId;
    if (shardId === 0) {
      await this.recordScheduleOutcome(run.schedule_id, ok);
      return;
    }
    const sched0 = this.env.SCHEDULER_DO.get(
      this.env.SCHEDULER_DO.idFromName(`${run.project_id}:${run.environment}:s0`)
    );
    await sched0.fetch("https://scheduler.internal/schedule-outcome", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ scheduleId: run.schedule_id, ok }),
    }).catch(() => {});
  }

  private async recordScheduleOutcome(scheduleId: string, ok: boolean): Promise<void> {
    const sched = this.ctx.storage.sql
      .exec<ScheduleRow>(`SELECT * FROM schedules WHERE schedule_id = ?`, scheduleId)
      .toArray()[0];
    if (!sched) return;

    if (ok) {
      if (sched.consecutive_failures > 0) {
        this.ctx.storage.sql.exec(
          `UPDATE schedules SET consecutive_failures = 0 WHERE schedule_id = ?`,
          scheduleId
        );
      }
      return;
    }

    const nextFailures = (sched.consecutive_failures ?? 0) + 1;
    const limit = sched.max_consecutive_failures;
    if (typeof limit === "number" && limit > 0 && nextFailures >= limit) {
      this.ctx.storage.sql.exec(
        `UPDATE schedules
         SET consecutive_failures = ?, enabled = 0, next_fire_ms = NULL, paused_reason = 'CIRCUIT_OPEN'
         WHERE schedule_id = ?`,
        nextFailures,
        scheduleId
      );
    } else {
      this.ctx.storage.sql.exec(
        `UPDATE schedules SET consecutive_failures = ? WHERE schedule_id = ?`,
        nextFailures,
        scheduleId
      );
    }
  }

  private async handleResumeSchedule(scheduleId: string): Promise<Response> {
    const sched = this.ctx.storage.sql
      .exec<ScheduleRow>(`SELECT * FROM schedules WHERE schedule_id = ?`, scheduleId)
      .toArray()[0];
    if (!sched) {
      return Response.json({ error: "SCHEDULE_NOT_FOUND" }, { status: 404 });
    }
    const nextFireMs = computeNextCronFireMs(sched.cron_expr, Date.now(), sched.timezone || "UTC");
    this.ctx.storage.sql.exec(
      `UPDATE schedules
       SET enabled = 1, consecutive_failures = 0, paused_reason = NULL, next_fire_ms = ?
       WHERE schedule_id = ?`,
      nextFireMs,
      scheduleId
    );
    await this.scheduleNextAlarm();
    return Response.json({
      scheduleId,
      enabled: true,
      consecutiveFailures: 0,
      pausedReason: null,
      nextFireMs,
    });
  }

  private async dispatchQueuedRun(runId: string): Promise<void> {
    const run = this.getRunRow(runId);
    if (!run || run.status !== "queued") return;

    // Enforce BOTH Concurrency Key & Named Queue limits BEFORE pushing or submitting pull demand!
    if (!this.hasConcurrencyCapacity(run)) {
      return;
    }

    if (isManagedCloudflarePool(run.pool)) {
      // Engine 1: Native Cloudflare Workers V8 Isolate ($0 I/O wait, ~2ms cold start, zero Container wake!)
      if (run.runtime_profile === "worker" && this.env.WORKER_EXECUTOR) {
        const grantRes = await this.handleGrantLease({
          runId: run.run_id,
          runnerId: "cf-worker-executor",
          slotId: `worker-${run.run_id}`,
          runnerArch: "linux/amd64",
          runnerKind: "worker",
        });
        if (!grantRes.ok) return;
        const { executePayload } = (await grantRes.json()) as { executePayload: ExecutePayload };
        const current = this.getRunRow(runId);
        if (
          current?.status !== "leased" ||
          current.active_attempt_id !== executePayload.attemptId ||
          current.active_lease_id !== executePayload.leaseId
        ) {
          return;
        }
        const secrets = executePayload.secrets ?? this.pendingSecrets.get(run.run_id);
        const storedBundles = run.bundles_json
          ? (JSON.parse(run.bundles_json) as StoredBundlesInfo)
          : null;
        const workerRes = await this.env.WORKER_EXECUTOR.fetch(
          "https://worker-executor.internal/execute",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              executePayload,
              secrets,
              callbackBaseUrl: this.env.CONTROL_PLANE_CALLBACK_URL ?? this.callbackOrigin,
              expectedBundleSha256: storedBundles?.workerSha256,
            }),
          }
        ).catch(() => null);

        if (workerRes && workerRes.ok) {
          return;
        }

        // Release mismatch (older pinned release draining during rolling deploy/rollback) or missing task:
        // gracefully release worker lease and fall back to Container using immutable R2 codeBundle!
        if (workerRes && (workerRes.status === 409 || workerRes.status === 404)) {
          const leased = this.getRunRow(runId);
          if (
            leased?.status === "leased" &&
            leased.active_attempt_id === executePayload.attemptId &&
            leased.active_lease_id === executePayload.leaseId
          ) {
            const now = Date.now();
            this.ctx.storage.sql.exec(
              `UPDATE attempts SET status = 'cancelled', updated_at_ms = ? WHERE attempt_id = ?`,
              now,
              executePayload.attemptId
            );
            this.ctx.storage.sql.exec(
              `UPDATE runs
               SET status = 'queued',
                   attempt_count = MAX(0, attempt_count - 1),
                   active_attempt_id = NULL,
                   active_lease_id = NULL,
                   active_runner_id = NULL,
                   active_slot_id = NULL,
                   updated_at_ms = ?
               WHERE run_id = ?`,
              now,
              runId
            );
          } else {
            return;
          }
        } else {
          return;
        }
      }

      // Engine 2: Managed Cloudflare Containers (full Node.js, native addons, heavy compute, or pinned fallback)
      const isIoFastLane = run.machine_preset === "io" || run.pool === "worker" || run.runtime_profile === "worker";
      const busySlots = new Set(
        this.ctx.storage.sql
          .exec<{ active_slot_id: string | null }>(
            `SELECT active_slot_id FROM runs
             WHERE pool IN ('cloudflare', 'worker')
               AND (active_runner_id IS NULL OR active_runner_id != 'cf-worker-executor')
               AND status IN ('leased', 'running', 'cancelling')`
          )
          .toArray()
          .map((r) => r.active_slot_id)
          .filter((v): v is string => Boolean(v))
      );

      let slotLabel: string;
      let physicalVmIdx: number;
      if (isIoFastLane) {
        let ioIdx = 0;
        while (busySlots.has(`managed-io-${ioIdx}`)) {
          ioIdx++;
        }
        slotLabel = `managed-io-${ioIdx}`;
        physicalVmIdx = Math.floor(ioIdx / IO_LANES_PER_INSTANCE);
      } else {
        let slotIdx = 0;
        while (busySlots.has(`managed-${slotIdx}`)) {
          slotIdx++;
        }
        slotLabel = `managed-${slotIdx}`;
        physicalVmIdx = slotIdx;
      }

      const modern = this.env.MANAGED_CONTAINER_ROUTE === "durable_object";
      const effectiveTier = isIoFastLane ? "io" : (run.machine_preset || "basic");
      const machineTier = effectiveTier !== "basic" ? [effectiveTier] : [];
      const parts = [run.tenant_id, run.project_id, run.environment, run.primary_region, run.runtime_profile, ...machineTier];
      const shardId = parseRunId(runId).shardId;
      const schedulerKey = `${run.project_id}:${run.environment}:s${shardId}`;
      const instanceKey = modern
        ? managedKey(parts, shardId, physicalVmIdx)
        : parts.join(":") + ":slot-" + physicalVmIdx;
      const capacity = modern ? this.env.MANAGED_CAPACITY_DO.getByName("application") : undefined;
      let guard: ManagedReservation | undefined;
      if (capacity) {
        const reserveUrl =
          `https://capacity.internal/reserve?schedulerKey=${encodeURIComponent(schedulerKey)}` +
          `&projectId=${encodeURIComponent(run.project_id)}`;
        const reservation = await capacity.fetch(reserveUrl, {
          method: "POST", body: instanceKey,
        });
        if (!reservation.ok) {
          // Waiter was atomically registered in ManagedCapacityDO on 429 so we wake immediately
          // on slot release, with a 10s safety-net alarm instead of a 2s polling storm!
          this.ctx.storage.sql.exec(
            "UPDATE runs SET next_wakeup_at_ms = ? WHERE run_id = ? AND status = 'queued'",
            Date.now() + 10_000, runId
          );
          await this.scheduleNextAlarm();
          return;
        }
        guard = await reservation.json<ManagedReservation>();
      }

      // A reservation is safe to settle before forwarding, or once the VM
      // confirms it accepted or explicitly rejected the attempt. Lost replies
      // retain the startup fence until its original deadline.
      let canSettle = true;
      try {
        // Concurrent dispatches can have selected the same logical slot across the RPC.
        if (guard && (!Number.isSafeInteger(guard.startByMs) || guard.startByMs <= Date.now() || this.ctx.storage.sql.exec(
          "SELECT 1 FROM runs WHERE pool IN ('cloudflare', 'worker') AND active_slot_id = ? AND status IN ('leased','running','cancelling') LIMIT 1",
          slotLabel
        ).toArray().length)) {
          this.ctx.storage.sql.exec(
            "UPDATE runs SET next_wakeup_at_ms = ? WHERE run_id = ? AND status = 'queued'",
            Date.now() + 250, runId
          );
          await this.scheduleNextAlarm();
          return;
        }

        const grantRes = await this.handleGrantLease({
          runId: run.run_id,
          runnerId: instanceKey,
          slotId: slotLabel,
          runnerArch: "linux/amd64",
          runnerKind: "managed",
        });
        if (!grantRes.ok) return;
        const { executePayload } = (await grantRes.json()) as { executePayload: ExecutePayload };
        const current = this.getRunRow(runId);
        if (current?.status !== "leased" || current.active_attempt_id !== executePayload.attemptId ||
            current.active_lease_id !== executePayload.leaseId) return;
        const secrets = executePayload.secrets ?? this.pendingSecrets.get(run.run_id);

        const instances = instanceNamespace(this.env, instanceKey);
        const instanceId = instances.idFromName(instanceKey);
        const instanceStub = instances.get(instanceId, {
          locationHint: run.primary_region as DurableObjectLocationHint,
        });

        canSettle = false;
        const dispatch = await instanceStub.fetch("https://instance.internal/execute", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            executePayload,
            startByMs: guard?.startByMs,
            secrets,
            callbackBaseUrl: this.env.CONTROL_PLANE_CALLBACK_URL ?? this.callbackOrigin,
            schedulerKey: `${run.project_id}:${run.environment}:s${parseRunId(run.run_id).shardId}`,
          }),
        });
        canSettle = dispatch.ok;
        // Only explicit pre-execution rejections are safe to finalize immediately.
        // Ambiguous network failures and duplicate deliveries keep their lease fence.
        if (modern && (dispatch.status === 409 || dispatch.status === 503)) {
          const rejection = await dispatch.json<{ accepted?: boolean; reason?: string }>().catch(() => null);
          const reason = rejection?.reason;
          if (rejection?.accepted === false && (
            reason === "CONTAINER_IMAGE_NOT_CONFIGURED" || reason === "CONTAINER_RUNTIME_NOT_CONFIGURED" ||
            reason === "CONTAINER_START_DEADLINE_EXCEEDED" ||
            (dispatch.status === 503 && (reason === "CONTAINER_IMAGE_NOT_FOUND" || reason === "CONTAINER_START_FAILED"))
          )) {
            canSettle = true;
            // A duplicate delivery may have ACKed while we waited for the rejection.
            // handleComplete also accepts running tasks, so fence this startup-only path.
            const leased = this.getRunRow(runId);
            if (leased?.status !== "leased" || leased.active_attempt_id !== executePayload.attemptId ||
                leased.active_lease_id !== executePayload.leaseId) return;
            await this.handleComplete({
              runId, attemptId: executePayload.attemptId, leaseId: executePayload.leaseId, ok: false,
              error: {
                code: reason,
                message: reason === "CONTAINER_IMAGE_NOT_FOUND"
                  ? "Managed container image not found for " + run.runtime_profile
                  : "Managed container rejected startup for " + run.runtime_profile,
                retryable: reason === "CONTAINER_START_DEADLINE_EXCEEDED" || reason === "CONTAINER_START_FAILED",
              },
            });
          }
        }
      } finally {
        if (capacity && guard?.reservationId && canSettle) {
          // A failed receipt must not cause another dispatch. The guard expires.
          try {
            await capacity.fetch("https://capacity.internal/settle", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ name: instanceKey, reservationId: guard.reservationId }),
            });
          } catch {
            // Preserve the original lease and rely on the deadline.
          }
        }
      }
      return;
    }

    const nextSeq = run.ticket_seq + 1;
    this.ctx.storage.sql.exec(`UPDATE runs SET ticket_seq = ? WHERE run_id = ?`, nextSeq, run.run_id);

    const poolId = this.env.POOL_DO.idFromName(run.pool);
    const poolStub = this.env.POOL_DO.get(poolId);
    const parsed = parseRunId(run.run_id);

    await poolStub.fetch("https://pool.internal/demands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticketId: createTicketId(run.run_id, nextSeq),
        runId: run.run_id,
        projectId: run.project_id,
        environment: run.environment,
        shardId: parsed.shardId,
        taskId: run.task_id,
        releaseId: run.release_id,
        concurrencyKey: run.concurrency_key,
        requiredCaps: parseTagsJson(run.required_caps_json),
        priority: 0,
      }),
    });
  }

  private getRunRow(runId: string): RunRow | undefined {
    return this.ctx.storage.sql
      .exec<RunRow>(`SELECT * FROM runs WHERE run_id = ?`, runId)
      .toArray()[0];
  }

  /** Save a projection in the same SQLite write turn as the state transition. */
  private publishRun(runId: string, eventType: OutboxQueueMessage["eventType"] = "run.updated"): void {
    const run = this.getRunRow(runId)!;
    if (run.workflow_clock !== null) {
      // A strict ordering survives both out-of-order delivery and same-ms transitions.
      run.updated_at_ms = Math.max(run.updated_at_ms, run.workflow_clock + 1);
      this.ctx.storage.sql.exec(
        "UPDATE runs SET workflow_clock = ?, updated_at_ms = ? WHERE run_id = ?",
        run.updated_at_ms, run.updated_at_ms, runId
      );
    }
    if (isTerminalRunStatus(run.status)) {
      this.pendingSecrets.delete(runId);
      const waiters = this.terminalWaiters.get(runId);
      if (waiters) {
        this.terminalWaiters.delete(runId);
        for (const notify of waiters) notify();
      }
      if (run.parent_run_id) {
        const wait = this.pendingWait(run.parent_run_id);
        if (wait?.kind === "child" && wait.runId === runId) {
          this.resolveWait(run.parent_run_id, wait, Date.now(), "ready");
        }
      }
    }
    const error = run.error_json ? JSON.parse(run.error_json) as StructuredTaskError : undefined;
    const msg: OutboxQueueMessage = {
      eventId: createEventId(), eventType, runId,
      ...(run.workflow_clock !== null ? { workflow: true } : {}),
      tenantId: run.tenant_id, projectId: run.project_id, environment: run.environment,
      taskId: run.task_id, releaseId: run.release_id, pool: run.pool, queueName: run.queue_name,
      concurrencyKey: run.concurrency_key, parentRunId: run.parent_run_id,
      outputRefJson: run.output_ref_json,
      callbackOrigin: this.env.CONTROL_PLANE_CALLBACK_URL ?? this.callbackOrigin,
      tags: parseTagsJson(run.tags_json), scheduledForMs: run.scheduled_for_ms,
      status: run.status, attemptCount: run.attempt_count,
      errorCode: error?.code, errorMessage: error?.message,
      createdAtMs: run.created_at_ms, timestampMs: run.updated_at_ms,
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO outbox_events (event_id, run_id, payload_json, attempts, next_retry_at_ms)
       VALUES (?, ?, ?, 0, ?)`,
      msg.eventId,
      msg.runId,
      JSON.stringify(msg),
      msg.timestampMs
    );
  }

  private async scheduleNextAlarm(): Promise<void> {
    const armedAt = await this.ctx.storage.getAlarm();
    const nextRun = this.ctx.storage.sql
      .exec<{ ts: number | null }>(
        `SELECT MIN(next_wakeup_at_ms) AS ts FROM runs WHERE next_wakeup_at_ms IS NOT NULL`
      )
      .toArray()[0]?.ts;

    const nextOutbox = this.ctx.storage.sql
      .exec<{ ts: number | null }>(
        `SELECT MIN(next_retry_at_ms) AS ts FROM outbox_events WHERE delivered_at_ms IS NULL`
      )
      .toArray()[0]?.ts;

    const nextSchedule = this.ctx.storage.sql
      .exec<{ ts: number | null }>(
        `SELECT MIN(next_fire_ms) AS ts FROM schedules WHERE enabled = 1 AND next_fire_ms IS NOT NULL`
      )
      .toArray()[0]?.ts;

    const candidates = [nextRun, nextOutbox, nextSchedule].filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v)
    );
    if (candidates.length === 0) return;

    const earliest = Math.min(...candidates);
    const target = Math.max(Date.now() + 50, earliest);
    // Heavy heartbeat or enqueue traffic must not keep postponing an earlier alarm.
    if (armedAt === null || armedAt > target) await this.ctx.storage.setAlarm(target);
  }
}
