import {
  INLINE_PAYLOAD_LIMIT_BYTES,
  LeaseHeartbeatItemSchema,
  PayloadRefSchema,
  ReleaseManifestSchema,
  RunIdSchema,
  RunStatusSchema,
  StreamLogsRequestSchema,
  StructuredTaskErrorSchema,
  TriggerTaskRequestSchema,
  WorkflowEventRequestSchema,
  WorkflowWaitSchema,
  createPrefixedId,
  isTerminalRunStatus,
  parseRunId,
  resolveDelayToEpochMs,
  selectShard,
  type PayloadRef,
  type ReleaseManifest,
  type RunDetail,
  type RunStatus,
  type TaskManifestEntry,
  type TriggerTaskRequest,
} from "@flaretask/protocol";
import { z } from "zod";
import { bypassLocalRunnerAuth, type Env, type OutboxQueueMessage } from "./env.js";
import { sha256Hex, signScopedToken, verifyScopedToken, type ScopedTokenPayload } from "./lib/auth.js";
import { validateSchedules } from "./lib/cron.js";
import {
  decryptSecretValue,
  encryptSecretValue,
  signR2DownloadUrl,
  verifyR2DownloadSignature,
} from "./lib/crypto.js";
import { renderConsoleHtml } from "./lib/console-html.js";
import { SchedulerDO, type StoredBundlesInfo } from "./do/scheduler-do.js";
import { PoolDO } from "./do/pool-do.js";
import { InstanceDO, ManagedInstanceDO } from "./do/instance-do.js";
import { ManagedCapacityDO, instanceNamespace } from "./do/managed-capacity.js";

export { SchedulerDO, PoolDO, InstanceDO, ManagedInstanceDO, ManagedCapacityDO };

interface AuthContext {
  tenantId: string;
  projectId: string;
  environment: string;
  readOnlyRunId?: string;
  scopes?: string[];
}

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

// Scope checks apply to the authenticated API surface only. Runner upgrades and
// execution callbacks have separate, credential-specific authorization.
function canAccessApi(auth: AuthContext, method: string, path: string): boolean {
  if (auth.readOnlyRunId) {
    const match = /^\/v1\/runs\/([^/]+)(?:\/(?:wait|logs|artifacts))?$/.exec(path);
    return method === "GET" && !!match && decodeURIComponent(match[1]!) === auth.readOnlyRunId;
  }
  if (auth.scopes?.includes("*")) return true;
  if (method === "GET" && /^\/v1\/runs\/[^/]+\/input$/.test(path)) {
    return auth.scopes?.includes("runs:input:read") ?? false;
  }
  const resource = path.split("/")[2];
  const group = resource === "schedules" ? "releases" : resource === "dlq" ? "runs" : resource;
  if (group !== "runs" && group !== "releases" && group !== "secrets") return false;
  return auth.scopes?.includes(`${group}:${method === "GET" ? "read" : "write"}`) ?? false;
}

function validRunId(value: string): boolean {
  return RunIdSchema.safeParse(value).success && Number.isSafeInteger(parseRunId(value).shardId);
}

function isLocalDevelopment(url: URL, env: Env): boolean {
  return env.ENVIRONMENT === "development" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

const STATUS_QUERY_ALIASES: Record<string, RunStatus> = {
  WAITING: "waiting",
  DELAYED: "scheduled",
  QUEUED: "queued",
  EXECUTING: "running",
  COMPLETED: "succeeded",
  FAILED: "failed",
  CANCELED: "cancelled",
  CANCELLED: "cancelled",
};

/**
 * Gateway Worker + Queue Event Pipeline Consumer + Independent Log Ingest + Console UI (v0.2)
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // 0. Health check & built-in Operations Console UI
    if (request.method === "GET" && url.pathname === "/healthz") {
      return Response.json({ ok: true, version: "0.2.0", env: env.ENVIRONMENT });
    }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/console")) {
      return new Response(renderConsoleHtml(isLocalDevelopment(url, env)), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (!env.JWT_SIGNING_SECRET?.trim()) {
      return Response.json({ error: "SIGNING_NOT_CONFIGURED" }, { status: 503 });
    }
    try {
      decodeURIComponent(url.pathname);
    } catch {
      return badRequest("INVALID_PATH_ENCODING");
    }

    // 1. Short-lived HMAC-signed single-object R2 download stream (zero raw R2 keys in runners!)
    if (request.method === "GET" && url.pathname === "/v1/r2/signed") {
      const r2Key = url.searchParams.get("key") ?? "";
      const exp = Number(url.searchParams.get("exp") ?? "0");
      const sig = url.searchParams.get("sig") ?? "";
      const ok = await verifyR2DownloadSignature({
        r2Key,
        exp,
        sig,
        secret: env.JWT_SIGNING_SECRET,
      });
      if (!ok) {
        return Response.json({ error: "INVALID_OR_EXPIRED_SIGNATURE" }, { status: 403 });
      }
      const obj = await env.ARTIFACTS_BUCKET.get(r2Key);
      if (!obj) {
        return Response.json({ error: "ARTIFACT_NOT_FOUND" }, { status: 404 });
      }
      return new Response(obj.body, {
        headers: {
          "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
          "cache-control": "private, max-age=300",
        },
      });
    }

    // 2. Self-Hosted / Dev Runner WSS upgrade -> PoolDO
    const poolConnectMatch = /^\/v1\/pools\/([^/]+)\/connect$/.exec(url.pathname);
    if (poolConnectMatch && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const poolId = decodeURIComponent(poolConnectMatch[1]!);
      const stub = env.POOL_DO.get(env.POOL_DO.idFromName(poolId));
      return stub.fetch(request);
    }

    // 3. Instant Runner credential revocation (updates D1 AND kicks live WSS in PoolDO)
    const revokeMatch = /^\/v1\/pools\/([^/]+)\/runners\/([^/]+)\/revoke$/.exec(url.pathname);
    if (request.method === "POST" && revokeMatch) {
      const poolId = decodeURIComponent(revokeMatch[1]!);
      const runnerId = decodeURIComponent(revokeMatch[2]!);
      const token = extractBearer(request);
      const local = bypassLocalRunnerAuth(env);
      if (!local && !token) return Response.json({ error: "Unauthorized" }, { status: 401 });
      // Authorize and revoke in one statement. A run-scoped read token is never a project key.
      const revoked = await env.CATALOG_DB.prepare(
        `UPDATE runners SET status = 'revoked' WHERE runner_id = ? AND pool_id = ?
         AND (? = 1 OR EXISTS (
           SELECT 1 FROM resource_pools p
           JOIN api_keys k ON k.tenant_id = p.tenant_id
           JOIN projects pr ON pr.project_id = k.project_id AND pr.tenant_id = p.tenant_id
           WHERE p.pool_id = runners.pool_id AND p.tenant_id = runners.tenant_id
             AND k.key_hash = ? AND k.status = 'active'
             AND k.project_id IN (SELECT value FROM json_each(p.allowed_projects_json))
             AND EXISTS (SELECT 1 FROM json_each(k.scopes_json) WHERE value IN ('*', 'runners:revoke'))
         ))`
      ).bind(runnerId, poolId, local ? 1 : 0, await sha256Hex(token ?? "")).run();
      if (!revoked.meta.changes) return Response.json({ error: "Forbidden" }, { status: 403 });
      const stub = env.POOL_DO.get(env.POOL_DO.idFromName(poolId));
      return stub.fetch("https://pool.internal/kick", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runnerId, reason: "revoked_by_admin" }),
      });
    }

    // 4. Independent Log Ingest (bypasses DO SQLite completely; writes chunked NDJSON to R2)
    if (request.method === "POST" && url.pathname === "/v1/logs/ingest") {
      return handleLogIngest(request, env);
    }

    // 5. Lease-verified Attempt artifact upload -> writes to attempt-scoped R2 prefix
    if (request.method === "POST" && url.pathname === "/v1/artifacts/upload") {
      return handleAttemptArtifactUpload(request, env, url.origin);
    }

    // 6. Attempt lifecycle callbacks & parent-child orchestration (authenticated via attemptToken JWT)
    if (request.method === "POST" && url.pathname === "/v1/attempts/trigger-child") {
      return handleAttemptTriggerChild(request, env, url.origin);
    }
    const childWaitMatch = /^\/v1\/attempts\/child\/([^/]+)\/wait$/.exec(url.pathname);
    if (request.method === "GET" && childWaitMatch) {
      return handleAttemptWaitChild(
        request,
        env,
        decodeURIComponent(childWaitMatch[1]!),
        url.searchParams.get("timeoutSec")
      );
    }
    if (
      request.method === "POST" &&
      (url.pathname === "/v1/attempts/ack" ||
        url.pathname === "/v1/attempts/heartbeat" ||
        url.pathname === "/v1/attempts/step" ||
        url.pathname === "/v1/attempts/complete")
    ) {
      return handleAttemptCallback(request, env, url.pathname);
    }

    // 7. Authenticated API routes
    const auth = await authenticateRequest(request, env);
    if (!auth) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!canAccessApi(auth, request.method, url.pathname)) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
    const runPath = /^\/v1\/runs\/([^/]+)/.exec(url.pathname);
    if (runPath && !validRunId(decodeURIComponent(runPath[1]!))) {
      return badRequest("INVALID_RUN_ID");
    }

    // 7a. Upload content-addressed release bundle to R2 (verifies SHA-256 on server!)
    const artifactUploadMatch = /^\/v1\/releases\/artifacts\/([a-z0-9-]+)\/([a-f0-9]{64})$/.exec(
      url.pathname
    );
    if (request.method === "PUT" && artifactUploadMatch) {
      return handleReleaseArtifactUpload(
        request,
        env,
        auth,
        artifactUploadMatch[1]!,
        artifactUploadMatch[2]!
      );
    }

    // 7b. Releases list, publish, rollback, and two-phase drain GC
    if (request.method === "GET" && url.pathname === "/v1/releases") {
      return handleListReleases(url, env, auth);
    }
    if (request.method === "POST" && url.pathname === "/v1/releases") {
      return handleUpsertRelease(request, env, auth, url.origin);
    }
    const rollbackMatch = /^\/v1\/releases\/([^/]+)\/rollback$/.exec(url.pathname);
    if (request.method === "POST" && rollbackMatch) {
      return handleRollbackRelease(decodeURIComponent(rollbackMatch[1]!), env, auth, url.origin);
    }
    const drainMatch = /^\/v1\/releases\/([^/]+)\/drain$/.exec(url.pathname);
    if (request.method === "POST" && drainMatch) {
      return handleDrainRelease(decodeURIComponent(drainMatch[1]!), env, auth);
    }

    // 7c. Dynamic Cron Schedules inspection
    if (request.method === "GET" && url.pathname === "/v1/schedules") {
      const schedStub = getSchedulerStub(env, auth.projectId, auth.environment, 0);
      return schedStub.fetch("https://scheduler.internal/schedules");
    }

    // 7d. Encrypted Secrets CRUD (AES-256-GCM at rest; never exposed to `dev` runners)
    if (request.method === "GET" && url.pathname === "/v1/secrets") {
      return handleListSecrets(env, auth);
    }
    const secretMatch = /^\/v1\/secrets\/([A-Za-z_][A-Za-z0-9_]*)$/.exec(url.pathname);
    if (secretMatch && (request.method === "PUT" || request.method === "DELETE")) {
      return request.method === "PUT"
        ? handlePutSecret(request, env, auth, secretMatch[1]!)
        : handleDeleteSecret(env, auth, secretMatch[1]!);
    }

    // 7e. Dead Letter Queue (DLQ)
    if (request.method === "GET" && url.pathname === "/v1/dlq") {
      const { results } = await env.CATALOG_DB.prepare(
        `SELECT * FROM dlq_entries WHERE project_id = ? AND environment = ? ORDER BY failed_at_ms DESC LIMIT 100`
      )
        .bind(auth.projectId, auth.environment)
        .all();
      return Response.json({ entries: results });
    }

    // 7f. Development-only deterministic Alarm trigger & R2 cleanup helper for test teardown
    if (
      request.method === "POST" &&
      url.pathname === "/v1/dev/empty-r2" &&
      isLocalDevelopment(url, env) && bypassLocalRunnerAuth(env)
    ) {
      let deleted = 0;
      let cursor: string | undefined;
      do {
        const listed = await env.ARTIFACTS_BUCKET.list({ cursor, limit: 500 });
        if (listed.objects.length > 0) {
          await env.ARTIFACTS_BUCKET.delete(listed.objects.map((o) => o.key));
          deleted += listed.objects.length;
        }
        cursor = listed.truncated ? listed.cursor : undefined;
      } while (cursor);
      return Response.json({ deleted });
    }
    if (
      request.method === "POST" &&
      url.pathname === "/v1/dev/run-alarm" &&
      isLocalDevelopment(url, env) && bypassLocalRunnerAuth(env)
    ) {
      const body = (await request.json().catch(() => ({}))) as {
        shardId?: number;
        forceExpireRunId?: string;
        forceImmediateRetryRunId?: string;
        forceCronScheduleId?: string;
        forceExpireIdempotencyKey?: string;
      };
      const schedStub = getSchedulerStub(env, auth.projectId, auth.environment, body.shardId ?? 0);
      return schedStub.fetch("https://scheduler.internal/dev/run-alarm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    // 7g. Run IDs have already been checked and scoped above.
    if (url.pathname === "/v1/runs") {
      if (request.method === "POST") return handleTriggerRun(request, env, auth, url.origin);
      if (request.method === "GET") return handleListRuns(url, env, auth);
    }

    const runRoute = /^\/v1\/runs\/([^/]+)(?:\/(wait|logs|artifacts|input|replay|cancel|events))?$/.exec(url.pathname);
    if (runRoute) {
      const runId = decodeURIComponent(runRoute[1]!);
      const action = runRoute[2];
      if (request.method === "GET" && action === "wait") {
        return waitForRunTerminal(env, auth.projectId, auth.environment, runId, url.searchParams.get("timeoutSec"));
      }
      if (request.method === "POST" && action === "replay") {
        return handleReplayRun(request, runId, env, auth, url.origin);
      }
      if (request.method === "GET" && action === "input") {
        const source = await replaySource(runId, env, auth);
        if (source instanceof Response) return source;
        const stored = await originalInput(source, env, auth, true);
        if (stored instanceof Response) return stored;
        return Response.json({ runId, input: stored.input }, {
          headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
        });
      }
      const sched = getSchedulerStub(env, auth.projectId, auth.environment, parseRunId(runId).shardId);
      if (request.method === "POST" && action === "events") {
        const event = WorkflowEventRequestSchema.safeParse(await request.json().catch(() => null));
        if (!event.success) return badRequest("INVALID_WORKFLOW_EVENT");
        if (new TextEncoder().encode(JSON.stringify(event.data.data ?? null)).length > INLINE_PAYLOAD_LIMIT_BYTES) {
          return Response.json({ error: "EVENT_TOO_LARGE" }, { status: 413 });
        }
        return sched.fetch("https://scheduler.internal/workflow-event", {
          method: "POST",
          body: JSON.stringify({ runId, event: event.data }),
        });
      }
      if (request.method === "POST" && action === "cancel") {
        return sched.fetch("https://scheduler.internal/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId }),
        });
      }
      if (request.method === "GET" && (!action || action === "logs" || action === "artifacts")) {
        // R2 prefixes are shared across environments. Verify ownership in the authoritative scheduler first.
        const diagnostics = !action && !auth.readOnlyRunId && url.searchParams.get("diagnostics") === "1";
        const run = await sched.fetch(`https://scheduler.internal/runs/${encodeURIComponent(runId)}${diagnostics ? "?diagnostics" : ""}`);
        if (!run.ok || !action) return run;
        await run.body?.cancel();
        return action === "logs"
          ? handleGetRunLogs(runId, env, auth)
          : handleListRunArtifacts(runId, env, auth, url.origin);
      }
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },

  /**
   * Event Pipeline Queue Consumer:
   * Updates async Console Read Index + Dead Letter Queue (DLQ) idempotently by `runId`/`eventId`.
   */
  async queue(batch: MessageBatch<OutboxQueueMessage>, env: Env): Promise<void> {
    // Within each attempt the state only moves forward. A retry re-enters queued
    // before the next lease increments attempt_count. Timestamps may tie or arrive late.
    const rank = (column: "excluded.status" | "run_read_index.status") =>
      `CASE ${column} WHEN 'waiting_release' THEN 0 WHEN 'scheduled' THEN 1
        WHEN 'leased' THEN 2 WHEN 'running' THEN 3 WHEN 'retry_wait' THEN 4
        WHEN 'queued' THEN 5 WHEN 'cancelling' THEN 6 ELSE 7 END`;
    for (const message of batch.messages) {
      const evt = message.body;
      try {
        await env.CATALOG_DB.prepare(
          `INSERT INTO run_read_index (
            run_id, tenant_id, project_id, environment, task_id, release_id, pool,
            queue_name, tags_json, scheduled_for_ms,
            status, attempt_count, error_code, error_message, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id) DO UPDATE SET
            status = excluded.status,
            attempt_count = excluded.attempt_count,
            queue_name = COALESCE(excluded.queue_name, run_read_index.queue_name),
            tags_json = CASE WHEN excluded.tags_json != '[]' THEN excluded.tags_json ELSE run_read_index.tags_json END,
            scheduled_for_ms = COALESCE(excluded.scheduled_for_ms, run_read_index.scheduled_for_ms),
            error_code = excluded.error_code,
            error_message = excluded.error_message,
            updated_at_ms = excluded.updated_at_ms
          WHERE run_read_index.status NOT IN ('succeeded', 'failed', 'cancelled')
            AND ${evt.workflow
              ? "excluded.updated_at_ms > run_read_index.updated_at_ms"
              : `(excluded.attempt_count > run_read_index.attempt_count
                OR (excluded.attempt_count = run_read_index.attempt_count
                  AND ${rank("excluded.status")} > ${rank("run_read_index.status")}))`}`
        )
          .bind(
            evt.runId,
            evt.tenantId,
            evt.projectId,
            evt.environment,
            evt.taskId,
            evt.releaseId,
            evt.pool,
            evt.queueName ?? null,
            JSON.stringify(evt.tags ?? []),
            evt.scheduledForMs ?? null,
            evt.status,
            evt.attemptCount,
            evt.errorCode ?? null,
            evt.errorMessage ?? null,
            evt.createdAtMs ?? evt.timestampMs,
            evt.timestampMs
          )
          .run();

        if (evt.eventType === "run.dlq") {
          await env.CATALOG_DB.prepare(
            `INSERT OR IGNORE INTO dlq_entries (
              run_id, project_id, environment, task_id, release_id,
              error_code, error_message, failed_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              evt.runId,
              evt.projectId,
              evt.environment,
              evt.taskId,
              evt.releaseId,
              evt.errorCode ?? "FAILED",
              evt.errorMessage ?? "Retries exhausted",
              evt.timestampMs
            )
            .run();
        }
        message.ack();
      } catch {
        message.retry();
      }
    }
  },
};

async function handleListRuns(url: URL, env: Env, auth: AuthContext): Promise<Response> {
  const statusParam = url.searchParams.get("status");
  const taskIdParam = url.searchParams.get("taskId");
  const tagParam = url.searchParams.get("tag");
  const requestedLimit = Number(url.searchParams.get("limit") ?? "50");
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) return badRequest("INVALID_LIMIT");
  const limit = Math.min(200, requestedLimit);

  let offset = 0;
  const cursorParam = url.searchParams.get("cursor");
  if (cursorParam) {
    try {
      // Older clients supplied the decimal offset directly.
      const decoded = /^\d+$/.test(cursorParam) ? cursorParam : atob(cursorParam);
      if (!/^\d+$/.test(decoded) || !Number.isSafeInteger(Number(decoded) + limit)) {
        return badRequest("INVALID_CURSOR");
      }
      offset = Number(decoded);
    } catch {
      return badRequest("INVALID_CURSOR");
    }
  }

  const conditions: string[] = ["project_id = ?", "environment = ?"];
  const bindings: unknown[] = [auth.projectId, auth.environment];

  const statuses: string[] = [];
  if (statusParam) {
    for (const raw of statusParam.split(",")) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const status = RunStatusSchema.safeParse(STATUS_QUERY_ALIASES[trimmed] ?? trimmed);
      if (!status.success) return badRequest("INVALID_STATUS");
      if (!statuses.includes(status.data)) statuses.push(status.data);
    }
  }
  if (statuses.length > 0) {
    conditions.push(`status IN (${statuses.map(() => "?").join(", ")})`);
    bindings.push(...statuses);
  }
  if (taskIdParam) {
    conditions.push("task_id = ?");
    bindings.push(taskIdParam);
  }
  if (tagParam) {
    conditions.push(
      `EXISTS (SELECT 1 FROM json_each(run_read_index.tags_json) WHERE value = ?)`
    );
    bindings.push(tagParam);
  }

  const onlyScheduled = statuses.length === 1 && statuses[0] === "scheduled";
  const orderClause = onlyScheduled
    ? "ORDER BY scheduled_for_ms ASC, created_at_ms ASC, run_id ASC"
    : "ORDER BY created_at_ms DESC, run_id DESC";

  const sql = `SELECT * FROM run_read_index WHERE ${conditions.join(" AND ")} ${orderClause} LIMIT ? OFFSET ?`;
  const { results } = await env.CATALOG_DB.prepare(sql)
    .bind(...bindings, limit + 1, offset)
    .all<Record<string, unknown>>();

  const hasMore = results.length > limit;
  const pageRows = hasMore ? results.slice(0, limit) : results;
  const nextCursor = hasMore ? btoa(String(offset + limit)) : null;

  const runs = pageRows.map((row) => {
    let tags: string[] = [];
    if (typeof row.tags_json === "string") {
      try {
        const parsed = JSON.parse(row.tags_json);
        if (Array.isArray(parsed)) tags = parsed.filter((v): v is string => typeof v === "string");
      } catch {
        tags = [];
      }
    }
    return {
      ...row,
      tags,
    };
  });

  return Response.json({
    projectId: auth.projectId,
    environment: auth.environment,
    runs,
    nextCursor,
    consistency: "eventual_read_index",
  });
}

async function waitForRunTerminal(
  env: Env,
  projectId: string,
  environment: string,
  runId: string,
  timeoutSecRaw: string | null,
  parentRunId?: string
): Promise<Response> {
  if (!validRunId(runId)) return badRequest("INVALID_RUN_ID");
  const requestedTimeout = Number(timeoutSecRaw ?? "20");
  if (!Number.isFinite(requestedTimeout) || requestedTimeout <= 0) return badRequest("INVALID_TIMEOUT");
  const parsed = parseRunId(runId);
  const schedStub = getSchedulerStub(env, projectId, environment, parsed.shardId);
  const timeoutSec = Math.min(25, Math.max(1, requestedTimeout));
  const deadline = Date.now() + timeoutSec * 1_000;

  while (true) {
    const res = await schedStub.fetch(
      `https://scheduler.internal/runs/${encodeURIComponent(runId)}`
    );
    if (!res.ok) return res;
    const detail = (await res.json()) as RunDetail;
    if (parentRunId && detail.parentRunId !== parentRunId) {
      return Response.json({ error: "CHILD_RUN_NOT_FOUND" }, { status: 404 });
    }
    if (isTerminalRunStatus(detail.status) || Date.now() >= deadline) {
      return Response.json(detail);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function hasActiveLease(env: Env, claims: ScopedTokenPayload): Promise<boolean> {
  const scheduler = getSchedulerStub(env, claims.projectId, claims.environment, parseRunId(claims.runId).shardId);
  const res = await scheduler.fetch("https://scheduler.internal/verify-lease", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runId: claims.runId, attemptId: claims.attemptId, leaseId: claims.leaseId }),
  });
  return res.ok && (await res.json<{ valid: boolean }>()).valid === true;
}

async function handleAttemptTriggerChild(
  request: Request,
  env: Env,
  origin: string
): Promise<Response> {
  const bearer = extractBearer(request);
  if (!bearer) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const claims = await verifyScopedToken(bearer, env.JWT_SIGNING_SECRET);
  if (!claims || claims.scope !== "attempt:exec" || !claims.attemptId || !claims.leaseId) {
    return Response.json({ error: "Invalid attempt token" }, { status: 403 });
  }

  if (!(await hasActiveLease(env, claims))) {
    return Response.json({ error: "LEASE_EXPIRED_OR_CANCELLED" }, { status: 409 });
  }

  const parsed = TriggerTaskRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { error: "INVALID_REQUEST", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  return enqueueTaskCore(
    {
      ...parsed.data,
      parentRunId: claims.runId,
      ...(claims.workflowReleaseId
        ? { preferredReleaseId: claims.workflowReleaseId, releaseMode: "strict" as const }
        : {}),
    },
    env,
    {
      tenantId: claims.tenantId,
      projectId: claims.projectId,
      environment: claims.environment,
    },
    origin,
    claims.workflowReleaseId ? claims : undefined
  );
}

async function handleAttemptWaitChild(
  request: Request,
  env: Env,
  childRunId: string,
  timeoutSecRaw: string | null
): Promise<Response> {
  const bearer = extractBearer(request);
  if (!bearer) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const claims = await verifyScopedToken(bearer, env.JWT_SIGNING_SECRET);
  if (!claims || claims.scope !== "attempt:exec" || !claims.attemptId || !claims.leaseId) {
    return Response.json({ error: "Invalid attempt token" }, { status: 403 });
  }
  if (!(await hasActiveLease(env, claims))) {
    return Response.json({ error: "LEASE_EXPIRED_OR_CANCELLED" }, { status: 409 });
  }
  return waitForRunTerminal(env, claims.projectId, claims.environment, childRunId, timeoutSecRaw, claims.runId);
}

async function handleReleaseArtifactUpload(
  request: Request,
  env: Env,
  auth: AuthContext,
  kind: string,
  expectedSha256: string
): Promise<Response> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  const actualSha = await sha256Hex(bytes);
  if (actualSha !== expectedSha256) {
    return Response.json(
      { error: "SHA256_MISMATCH", expected: expectedSha256, actual: actualSha },
      { status: 400 }
    );
  }
  const r2Key = `tenants/${auth.tenantId}/projects/${auth.projectId}/bundles/${kind}/${actualSha}.tar.gz`;
  await env.ARTIFACTS_BUCKET.put(r2Key, bytes, {
    httpMetadata: { contentType: "application/gzip" },
  });
  return Response.json({ r2Key, sha256: actualSha, sizeBytes: bytes.byteLength }, { status: 201 });
}

async function handleListReleases(
  url: URL,
  env: Env,
  auth: AuthContext
): Promise<Response> {
  const hashFilter = url.searchParams.get("taskContentHash");
  const envRow = await env.CATALOG_DB.prepare(
    `SELECT default_release_id FROM environments WHERE project_id = ? AND environment = ?`
  )
    .bind(auth.projectId, auth.environment)
    .first<{ default_release_id: string | null }>();

  const stmt = hashFilter
    ? env.CATALOG_DB.prepare(
        `SELECT release_id, commit_sha, task_content_hash, status, runtime_profile, manifest_json, created_at_ms, updated_at_ms
         FROM releases WHERE project_id = ? AND environment = ? AND task_content_hash = ?
         ORDER BY created_at_ms DESC LIMIT 20`
      ).bind(auth.projectId, auth.environment, hashFilter)
    : env.CATALOG_DB.prepare(
        `SELECT release_id, commit_sha, task_content_hash, status, runtime_profile, manifest_json, created_at_ms, updated_at_ms
         FROM releases WHERE project_id = ? AND environment = ?
         ORDER BY created_at_ms DESC LIMIT 50`
      ).bind(auth.projectId, auth.environment);

  const { results } = await stmt.all();
  return Response.json({
    defaultReleaseId: envRow?.default_release_id ?? null,
    releases: results,
  });
}

const PublishSchema = z.object({
  manifest: ReleaseManifestSchema,
  status: z.enum(["building", "verifying", "ready", "failed"]),
  setAsDefault: z.boolean().optional(),
  failureReason: z.string().nullish(),
});

function validateRelease(
  manifest: ReleaseManifest, auth: AuthContext, releaseId: string, checkSchedules: boolean
): Response | null {
  if (manifest.projectId !== auth.projectId || manifest.environment !== auth.environment ||
      manifest.releaseId !== releaseId) {
    return Response.json({ error: "RELEASE_SCOPE_MISMATCH" }, { status: 403 });
  }
  const prefix = `tenants/${auth.tenantId}/projects/${auth.projectId}/bundles/`;
  for (const { r2Key } of [manifest.codeBundle, ...Object.values(manifest.depsBundles)]) {
    // Keep legacy unprefixed fixture bundles separate from reserved storage namespaces.
    if (r2Key.startsWith("platform/") || (r2Key.startsWith("tenants/") && !r2Key.startsWith(prefix)) ||
        r2Key.split("/").some(segment => segment === "." || segment === "..")) {
      return Response.json({ error: "BUNDLE_SCOPE_MISMATCH" }, { status: 403 });
    }
  }
  if (new Set(manifest.tasks.map(task => task.id)).size !== manifest.tasks.length) {
    return badRequest("DUPLICATE_TASK_ID");
  }
  if (checkSchedules) {
    try {
      validateSchedules(manifest);
    } catch {
      return badRequest("INVALID_SCHEDULE");
    }
  }
  return null;
}

function storedManifest(json: string): ReleaseManifest | null {
  try {
    return ReleaseManifestSchema.parse(JSON.parse(json));
  } catch {
    return null;
  }
}

async function handleUpsertRelease(
  request: Request,
  env: Env,
  auth: AuthContext,
  origin: string
): Promise<Response> {
  const parsed = PublishSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest("INVALID_RELEASE");
  const body = parsed.data;
  const { manifest } = body;
  const invalid = validateRelease(manifest, auth, manifest.releaseId, true);
  if (invalid) return invalid;
  const now = Date.now();

  const saved = await env.CATALOG_DB.prepare(
    `INSERT INTO releases (
      release_id, project_id, environment, commit_sha, task_content_hash, status,
      runtime_profile, runtime_image_digest, manifest_json, failure_reason,
      created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(release_id) DO UPDATE SET
      status = excluded.status,
      manifest_json = excluded.manifest_json,
      failure_reason = excluded.failure_reason,
      updated_at_ms = excluded.updated_at_ms
    WHERE releases.project_id = excluded.project_id
      AND releases.environment = excluded.environment
      AND releases.task_content_hash = excluded.task_content_hash
      AND releases.status NOT IN ('draining', 'tombstoned', 'purged')`
  )
    .bind(
      manifest.releaseId,
      auth.projectId,
      auth.environment,
      manifest.commitSha ?? null,
      manifest.taskContentHash,
      body.status,
      manifest.runtimeProfile,
      manifest.runtimeImageDigest,
      JSON.stringify(manifest),
      body.failureReason ?? null,
      now,
      now
    )
    .run();

  if (!saved.meta.changes) {
    return Response.json({ error: "RELEASE_ID_CONFLICT" }, { status: 409 });
  }

  if (body.status === "ready" && body.setAsDefault) {
    await env.CATALOG_DB.prepare(
      `UPDATE environments SET default_release_id = ?, updated_at_ms = ?
       WHERE project_id = ? AND environment = ?`
    )
      .bind(manifest.releaseId, now, auth.projectId, auth.environment)
      .run();

    const sched0 = getSchedulerStub(env, auth.projectId, auth.environment, 0);
    await sched0.fetch("https://scheduler.internal/sync-schedules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: auth.tenantId, manifest, callbackOrigin: origin }),
    });
  }

  if (body.status === "ready" || body.status === "failed") {
    const envRow = await env.CATALOG_DB.prepare(
      `SELECT scheduler_shard_count FROM environments WHERE project_id = ? AND environment = ?`
    )
      .bind(auth.projectId, auth.environment)
      .first<{ scheduler_shard_count: number }>();
    const shardCount = envRow?.scheduler_shard_count ?? 1;
    for (let s = 0; s < shardCount; s++) {
      const schedStub = getSchedulerStub(env, auth.projectId, auth.environment, s);
      let hasMore: boolean;
      do {
        const notification = await schedStub.fetch("https://scheduler.internal/release-ready", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            releaseId: manifest.releaseId,
            ready: body.status === "ready",
            failureReason: body.failureReason,
          }),
        });
        if (!notification.ok) return Response.json({ error: "RELEASE_NOTIFICATION_FAILED" }, { status: 503 });
        hasMore = (await notification.json() as { hasMore?: boolean }).hasMore === true;
      } while (hasMore);
    }
  }

  return Response.json({ releaseId: manifest.releaseId, status: body.status });
}

async function handleRollbackRelease(
  releaseId: string,
  env: Env,
  auth: AuthContext,
  origin: string
): Promise<Response> {
  const rel = await env.CATALOG_DB.prepare(
    `SELECT release_id, status, manifest_json FROM releases
     WHERE release_id = ? AND project_id = ? AND environment = ?`
  )
    .bind(releaseId, auth.projectId, auth.environment)
    .first<{ release_id: string; status: string; manifest_json: string }>();

  if (!rel) return Response.json({ error: "RELEASE_NOT_FOUND" }, { status: 404 });
  if (rel.status !== "ready") {
    return Response.json(
      { error: "RELEASE_NOT_READY_FOR_ROLLBACK", status: rel.status },
      { status: 409 }
    );
  }

  const manifest = storedManifest(rel.manifest_json);
  if (!manifest) return badRequest("INVALID_RELEASE");
  const invalid = validateRelease(manifest, auth, releaseId, true);
  if (invalid) return invalid;
  const now = Date.now();
  await env.CATALOG_DB.prepare(
    `UPDATE environments SET default_release_id = ?, updated_at_ms = ?
     WHERE project_id = ? AND environment = ?`
  )
    .bind(releaseId, now, auth.projectId, auth.environment)
    .run();

  const sched0 = getSchedulerStub(env, auth.projectId, auth.environment, 0);
  await sched0.fetch("https://scheduler.internal/sync-schedules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tenantId: auth.tenantId, manifest, callbackOrigin: origin }),
  });

  return Response.json({ defaultReleaseId: releaseId, rolledBack: true });
}

async function handleDrainRelease(
  releaseId: string,
  env: Env,
  auth: AuthContext
): Promise<Response> {
  const now = Date.now();
  const drained = await env.CATALOG_DB.prepare(
    `UPDATE releases SET status = 'draining', draining_since_ms = ?, updated_at_ms = ?
     WHERE release_id = ? AND project_id = ? AND environment = ?`
  )
    .bind(now, now, releaseId, auth.projectId, auth.environment)
    .run();
  if (!drained.meta.changes) {
    return Response.json({ error: "RELEASE_NOT_FOUND" }, { status: 404 });
  }

  const envRow = await env.CATALOG_DB.prepare(
    `SELECT scheduler_shard_count FROM environments WHERE project_id = ? AND environment = ?`
  )
    .bind(auth.projectId, auth.environment)
    .first<{ scheduler_shard_count: number }>();
  const shardCount = envRow?.scheduler_shard_count ?? 1;
  let totalActiveRefs = 0;
  for (let s = 0; s < shardCount; s++) {
    const schedStub = getSchedulerStub(env, auth.projectId, auth.environment, s);
    const res = await schedStub.fetch(
      `https://scheduler.internal/release-refs?releaseId=${encodeURIComponent(releaseId)}`
    );
    if (res.ok) {
      const data = (await res.json()) as { activeRefCount: number };
      totalActiveRefs += data.activeRefCount;
    }
  }
  return Response.json({ releaseId, status: "draining", activeRefCount: totalActiveRefs });
}

async function handleListSecrets(env: Env, auth: AuthContext): Promise<Response> {
  const { results } = await env.CATALOG_DB.prepare(
    `SELECT name, allowed_pool_ids_json, updated_at_ms FROM encrypted_secrets
     WHERE project_id = ? AND environment = ? ORDER BY name ASC`
  )
    .bind(auth.projectId, auth.environment)
    .all<{ name: string; allowed_pool_ids_json: string | null; updated_at_ms: number }>();

  return Response.json({
    secrets: results.map((r) => ({
      name: r.name,
      allowedPools: r.allowed_pool_ids_json ? (JSON.parse(r.allowed_pool_ids_json) as string[]) : null,
      updatedAtMs: r.updated_at_ms,
    })),
  });
}

async function handlePutSecret(
  request: Request,
  env: Env,
  auth: AuthContext,
  name: string
): Promise<Response> {
  const parsed = z.object({
    value: z.string(),
    allowedPools: z.array(z.string().min(1)).nullish(),
  }).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest("INVALID_SECRET");
  const body = parsed.data;
  const { ciphertextB64, ivB64 } = await encryptSecretValue(body.value, env.JWT_SIGNING_SECRET);
  const now = Date.now();
  await env.CATALOG_DB.prepare(
    `INSERT INTO encrypted_secrets (
      secret_id, project_id, environment, name, ciphertext_b64, iv_b64, allowed_pool_ids_json, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, environment, name) DO UPDATE SET
      ciphertext_b64 = excluded.ciphertext_b64,
      iv_b64 = excluded.iv_b64,
      allowed_pool_ids_json = excluded.allowed_pool_ids_json,
      updated_at_ms = excluded.updated_at_ms`
  )
    .bind(
      createPrefixedId("sec"),
      auth.projectId,
      auth.environment,
      name,
      ciphertextB64,
      ivB64,
      body.allowedPools ? JSON.stringify(body.allowedPools) : null,
      now
    )
    .run();
  return Response.json({ name, stored: true });
}

async function handleDeleteSecret(env: Env, auth: AuthContext, name: string): Promise<Response> {
  await env.CATALOG_DB.prepare(
    `DELETE FROM encrypted_secrets WHERE project_id = ? AND environment = ? AND name = ?`
  )
    .bind(auth.projectId, auth.environment, name)
    .run();
  return Response.json({ name, deleted: true });
}

async function loadDecryptedSecretsForPool(
  env: Env,
  auth: AuthContext,
  pool: string
): Promise<Record<string, string>> {
  // Hard security rule: NEVER send stored server secrets to a `dev:*` developer laptop runner!
  if (pool.startsWith("dev:")) return {};

  const { results } = await env.CATALOG_DB.prepare(
    `SELECT name, ciphertext_b64, iv_b64, allowed_pool_ids_json FROM encrypted_secrets
     WHERE project_id = ? AND environment = ?`
  )
    .bind(auth.projectId, auth.environment)
    .all<{
      name: string;
      ciphertext_b64: string;
      iv_b64: string;
      allowed_pool_ids_json: string | null;
    }>();

  const out: Record<string, string> = {};
  for (const row of results) {
    if (row.allowed_pool_ids_json) {
      const allowed = JSON.parse(row.allowed_pool_ids_json) as string[];
      if (!allowed.includes(pool)) continue;
    }
    out[row.name] = await decryptSecretValue(
      row.ciphertext_b64,
      row.iv_b64,
      env.JWT_SIGNING_SECRET
    );
  }
  return out;
}

async function handleTriggerRun(
  request: Request,
  env: Env,
  auth: AuthContext,
  origin: string
): Promise<Response> {
  const parsed = TriggerTaskRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "INVALID_REQUEST", details: parsed.error.flatten() }, { status: 400 });
  }
  return enqueueTaskCore(parsed.data, env, auth, origin);
}

async function enqueueTaskCore(
  req: TriggerTaskRequest,
  env: Env,
  auth: AuthContext,
  origin: string,
  workflowParent?: ScopedTokenPayload,
  replay?: { from: string; original?: { inputRef: PayloadRef; inputHash: string } }
): Promise<Response> {
  const envRow = await env.CATALOG_DB.prepare(
    `SELECT e.default_release_id, e.scheduler_shard_count, p.primary_region
     FROM environments e
     JOIN projects p ON p.project_id = e.project_id
     WHERE e.project_id = ? AND e.environment = ?`
  )
    .bind(auth.projectId, auth.environment)
    .first<{
      default_release_id: string | null;
      scheduler_shard_count: number;
      primary_region: string;
    }>();

  const shardCount = envRow?.scheduler_shard_count ?? 1;
  const primaryRegion = envRow?.primary_region ?? "enam";

  const releaseRow = await resolveReleaseRow(env, auth, req, envRow?.default_release_id ?? null);
  if (!releaseRow) {
    return Response.json(
      { error: "RELEASE_NOT_FOUND", message: "No matching release found for project environment" },
      { status: 404 }
    );
  }

  // A drain blocks new roots. Let an already running workflow finish on
  // its signed, pinned release. SchedulerDO rechecks the lease on enqueue.
  const pinnedDuringDrain = releaseRow.status === "draining" &&
    workflowParent?.workflowReleaseId === releaseRow.release_id;
  if (
    (releaseRow.status === "draining" && !pinnedDuringDrain) ||
    releaseRow.status === "tombstoned" ||
    releaseRow.status === "purged"
  ) {
    return Response.json(
      { error: "RELEASE_DEPRECATED", releaseId: releaseRow.release_id, status: releaseRow.status },
      { status: 410 }
    );
  }

  const releaseReady = releaseRow.status === "ready" || pinnedDuringDrain;
  if (!releaseReady && req.releaseMode === "strict") {
    return Response.json(
      { error: "RELEASE_NOT_READY", releaseId: releaseRow.release_id, status: releaseRow.status },
      { status: 409 }
    );
  }
  if (!releaseReady && releaseRow.status === "failed") {
    return Response.json(
      { error: "RELEASE_BUILD_FAILED", releaseId: releaseRow.release_id },
      { status: 422 }
    );
  }

  const manifest = storedManifest(releaseRow.manifest_json);
  if (!manifest) return badRequest("INVALID_RELEASE");
  const invalid = validateRelease(manifest, auth, releaseRow.release_id, false);
  if (invalid) return invalid;
  const taskEntry: TaskManifestEntry | undefined = manifest.tasks.find((t) => t.id === req.taskId);
  if (!taskEntry) {
    return Response.json(
      { error: "TASK_NOT_IN_RELEASE", taskId: req.taskId, releaseId: manifest.releaseId },
      { status: 404 }
    );
  }

  const targetPool = req.poolOverride ?? taskEntry.pool;
  if (targetPool !== "cloudflare" && !bypassLocalRunnerAuth(env)) {
    const dev = targetPool.startsWith("dev:");
    const allowed = await env.CATALOG_DB.prepare(
      `SELECT 1 FROM resource_pools
       WHERE pool_id = ? AND tenant_id = ? AND kind = ?
         AND ? IN (SELECT value FROM json_each(allowed_projects_json))`
    ).bind(targetPool, auth.tenantId, dev ? "dev" : "self-hosted", auth.projectId).first();
    if (!allowed || (dev && /^(prod|production)$/i.test(auth.environment))) {
      return Response.json({ error: "POOL_NOT_AUTHORIZED" }, { status: 403 });
    }
  }

  let scheduledForMs: number | null = null;
  if (req.delay !== undefined) {
    try {
      scheduledForMs = resolveDelayToEpochMs(req.delay);
    } catch (err) {
      return Response.json(
        { error: "INVALID_DELAY", message: err instanceof Error ? err.message : String(err) },
        { status: 400 }
      );
    }
  } else if (req.runAt) {
    scheduledForMs = Date.parse(req.runAt);
  } else if (req.delaySec && req.delaySec > 0) {
    scheduledForMs = Date.now() + req.delaySec * 1000;
  }
  if (scheduledForMs !== null && !Number.isFinite(new Date(scheduledForMs).getTime())) {
    return badRequest("INVALID_DELAY");
  }

  const { inputRef, inputHash } = replay?.original ?? await storeInput(req.input ?? null, env, auth);

  const secrets = await loadDecryptedSecretsForPool(env, auth, targetPool);

  const bundles: StoredBundlesInfo = {
    codeR2Key: manifest.codeBundle.r2Key,
    codeSha256: manifest.codeBundle.sha256,
    depsByArch: Object.fromEntries(
      Object.entries(manifest.depsBundles).map(([arch, ref]) => [
        arch,
        { r2Key: ref.r2Key, sha256: ref.sha256 },
      ])
    ),
  };

  const queueName = req.queueOverride ?? taskEntry.queueName ?? null;
  let queueConcurrencyLimit: number | null = null;
  if (queueName) {
    if (queueName === taskEntry.queueName && taskEntry.queueConcurrencyLimit !== undefined) {
      queueConcurrencyLimit = taskEntry.queueConcurrencyLimit;
    } else {
      const sameQueueTask = manifest.tasks.find(
        (t) => t.queueName === queueName && t.queueConcurrencyLimit !== undefined
      );
      queueConcurrencyLimit = sameQueueTask?.queueConcurrencyLimit ?? null;
    }
  }

  const idempotencyKey = req.idempotencyKey ?? createPrefixedId("idem");
  // Keep parent registration, completion and wakeup on one SQLite shard.
  // Only a lease verified by the gateway can choose its parent's shard.
  const shardId = workflowParent ? parseRunId(workflowParent.runId).shardId : selectShard(idempotencyKey, shardCount);
  const tags = req.tags ?? [];

  const schedStub = getSchedulerStub(env, auth.projectId, auth.environment, shardId);
  const enqueueRes = await schedStub.fetch("https://scheduler.internal/enqueue", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tenantId: auth.tenantId,
      projectId: auth.projectId,
      environment: auth.environment,
      shardId,
      taskId: taskEntry.id,
      workflow: taskEntry.workflow,
      workflowParent: workflowParent && {
        runId: workflowParent.runId, attemptId: workflowParent.attemptId, leaseId: workflowParent.leaseId,
      },
      releaseId: manifest.releaseId,
      releaseReady,
      pool: targetPool,
      runtimeProfile: taskEntry.runtime,
      queueName,
      queueConcurrencyLimit,
      concurrencyKey: req.concurrencyKey ?? null,
      concurrencyLimit: taskEntry.concurrencyLimit ?? null,
      tags,
      parentRunId: req.parentRunId ?? null,
      replayedFrom: replay?.from,
      bundles,
      idempotencyKey,
      idempotencyKeyTtlSec: req.idempotencyKeyTtlSec ?? null,
      inputHash,
      inputRef,
      maxAttempts: taskEntry.retry.maxAttempts,
      retryBackoff: taskEntry.retry.backoff,
      retryFactor: taskEntry.retry.factor,
      retryInitialDelayMs: taskEntry.retry.initialDelayMs,
      retryMaxDelayMs: taskEntry.retry.maxDelayMs,
      retryRandomize: taskEntry.retry.randomize,
      timeoutSec: taskEntry.timeoutSec,
      leaseDurationSec: taskEntry.leaseDurationSec,
      disconnectGraceSec: taskEntry.retry.disconnectGraceSec,
      scheduledForMs,
      releaseWaitTimeoutSec: req.releaseWaitTimeoutSec,
      primaryRegion,
      callbackOrigin: env.CONTROL_PLANE_CALLBACK_URL ?? origin,
      secrets,
    }),
  });

  const enqueueBody = (await enqueueRes.json()) as {
    runId?: string;
    status?: string;
    releaseId?: string;
    deduplicated?: boolean;
    createdAtMs?: number;
  };
  if (!enqueueRes.ok || !enqueueBody.runId) {
    return Response.json(enqueueBody, { status: enqueueRes.status });
  }

  // Immediate read-your-writes projection for newly created runs (Outbox -> Queue remains authoritative for all updates)
  if (!enqueueBody.deduplicated) {
    const now = enqueueBody.createdAtMs ?? Date.now();
    await env.CATALOG_DB.prepare(
      `INSERT OR IGNORE INTO run_read_index (
        run_id, tenant_id, project_id, environment, task_id, release_id, pool,
        queue_name, tags_json, scheduled_for_ms, status, attempt_count, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    )
      .bind(
        enqueueBody.runId,
        auth.tenantId,
        auth.projectId,
        auth.environment,
        taskEntry.id,
        manifest.releaseId,
        targetPool,
        queueName,
        JSON.stringify(tags),
        scheduledForMs,
        enqueueBody.status ?? "queued",
        now,
        now
      )
      .run()
      .catch(() => {});
  }

  let publicAccessToken: string | undefined;
  if (req.issuePublicReadToken) {
    publicAccessToken = await signScopedToken(
      {
        sub: `public:${enqueueBody.runId}`,
        scope: "run:read",
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        environment: auth.environment,
        runId: enqueueBody.runId,
        exp: Math.floor(Date.now() / 1000) + req.issuePublicReadToken.ttlSec,
      },
      env.JWT_SIGNING_SECRET
    );
  }

  return Response.json(
    {
      runId: enqueueBody.runId,
      status: enqueueBody.status,
      releaseId: enqueueBody.releaseId,
      deduplicated: enqueueBody.deduplicated,
      publicAccessToken,
    },
    { status: 202 }
  );
}

function inputKey(auth: AuthContext, hash: string): string {
  return `tenants/${auth.tenantId}/projects/${auth.projectId}/inputs/${hash}.json`;
}

type StoredInput = { inputHash: string; inputRef: PayloadRef };

async function storeInput(input: unknown, env: Env, auth: AuthContext): Promise<StoredInput> {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  const inputHash = await sha256Hex(bytes);
  const sizeBytes = bytes.byteLength;
  if (sizeBytes <= INLINE_PAYLOAD_LIMIT_BYTES) {
    return { inputHash, inputRef: { kind: "inline", json: input, sizeBytes } };
  }
  const r2Key = inputKey(auth, inputHash);
  await env.ARTIFACTS_BUCKET.put(r2Key, bytes, { httpMetadata: { contentType: "application/json" } });
  return { inputHash, inputRef: { kind: "r2", r2Key, sha256: inputHash, sizeBytes } };
}

async function originalInput(
  { inputHash, inputRefJson }: { inputHash: string; inputRefJson: string },
  env: Env,
  auth: AuthContext,
  reveal = false
): Promise<(StoredInput & { input?: unknown }) | Response> {
  const invalid = () => Response.json({ error: "REPLAY_INPUT_INVALID" }, { status: 409 });
  let ref: PayloadRef;
  try {
    ref = PayloadRefSchema.parse(JSON.parse(inputRefJson));
  } catch {
    return invalid();
  }
  if (ref.kind === "inline") {
    if (ref.json === undefined) return invalid();
    const bytes = new TextEncoder().encode(JSON.stringify(ref.json));
    if (bytes.byteLength !== ref.sizeBytes || await sha256Hex(bytes) !== inputHash) return invalid();
    return { inputRef: ref, inputHash, input: ref.json };
  }
  // Never follow a stored URL or copy a reference from another project. Verify
  // the exact bytes accepted at enqueue, then reuse the immutable object.
  if (ref.sha256 !== inputHash || ref.r2Key !== inputKey(auth, inputHash)) return invalid();
  let input: unknown;
  try {
    const object = await env.ARTIFACTS_BUCKET.get(ref.r2Key);
    if (!object) return Response.json({ error: "REPLAY_INPUT_UNAVAILABLE" }, { status: 410 });
    if (object.size !== ref.sizeBytes) return invalid();
    const bytes = await object.arrayBuffer();
    if (await sha256Hex(bytes) !== inputHash) return invalid();
    if (reveal) {
      try { input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)); }
      catch { return invalid(); }
    }
  } catch {
    return Response.json({ error: "REPLAY_INPUT_READ_FAILED" }, { status: 503 });
  }
  const { r2Key, sha256, sizeBytes } = ref;
  return { inputHash, inputRef: { kind: "r2", r2Key, sha256, sizeBytes }, input };
}

async function replaySource(runId: string, env: Env, auth: AuthContext) {
  const stub = getSchedulerStub(env, auth.projectId, auth.environment, parseRunId(runId).shardId);
  const res = await stub.fetch("https://scheduler.internal/replay-source", {
    method: "POST",
    body: JSON.stringify({ runId, projectId: auth.projectId, environment: auth.environment, tenantId: auth.tenantId }),
  });
  if (!res.ok) return res;
  return res.json<Pick<RunDetail, "taskId" | "releaseId" | "pool" | "concurrencyKey" | "queueName" | "tags"> & {
    inputRefJson: string;
    inputHash: string;
  }>();
}

const ReplayRequestSchema = z.object({
  input: z.unknown().optional(),
  releaseMode: z.enum(["original", "latest"]).default("original"),
}).strict();

async function handleReplayRun(
  request: Request,
  originalRunId: string,
  env: Env,
  auth: AuthContext,
  origin: string
): Promise<Response> {
  const raw = await request.text();
  let options: z.infer<typeof ReplayRequestSchema>;
  try {
    options = ReplayRequestSchema.parse(raw.trim() ? JSON.parse(raw) : {});
  } catch {
    return badRequest("INVALID_REPLAY_REQUEST");
  }
  const orig = await replaySource(originalRunId, env, auth);
  if (orig instanceof Response) return orig;

  const original = Object.hasOwn(options, "input") ? undefined : await originalInput(orig, env, auth);
  if (original instanceof Response) return original;
  const replayRes = await enqueueTaskCore(
    {
      taskId: orig.taskId,
      input: options.input,
      preferredReleaseId: orig.releaseId,
      releaseMode: options.releaseMode === "latest" ? "latest" : "strict-with-grace",
      releaseWaitTimeoutSec: 120,
      concurrencyKey: orig.concurrencyKey ?? undefined,
      queueOverride: orig.queueName ?? undefined,
      tags: orig.tags,
      poolOverride: orig.pool,
    },
    env,
    auth,
    origin,
    undefined,
    { from: originalRunId, original }
  );
  const replayBody = (await replayRes.json()) as { runId?: string; status?: string };

  if (replayRes.ok && replayBody.runId) {
    // The scheduler already persisted replay provenance. A failed projection
    // must not turn a successful enqueue into an invitation to submit twice.
    await env.CATALOG_DB.prepare(
      "UPDATE dlq_entries SET replayed_run_id = ? WHERE run_id = ? AND project_id = ? AND environment = ?"
    ).bind(replayBody.runId, originalRunId, auth.projectId, auth.environment)
      .run().catch(() => console.warn("Could not update the dead-letter replay link", originalRunId));
  }
  return Response.json(
    { ...replayBody, replayedFrom: originalRunId },
    { status: replayRes.status }
  );
}

async function handleAttemptArtifactUpload(
  request: Request,
  env: Env,
  origin: string
): Promise<Response> {
  const bearer = extractBearer(request);
  if (!bearer) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const claims = await verifyScopedToken(bearer, env.JWT_SIGNING_SECRET);
  if (!claims || claims.scope !== "attempt:exec" || !claims.attemptId || !claims.leaseId) {
    return Response.json({ error: "Invalid attempt token" }, { status: 403 });
  }

  if (!(await hasActiveLease(env, claims))) {
    return Response.json({ error: "LEASE_EXPIRED_OR_CANCELLED" }, { status: 409 });
  }

  const url = new URL(request.url);
  const rawName = url.searchParams.get("name") ?? "artifact.bin";
  const safeName = rawName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const contentType = request.headers.get("content-type") ?? "application/octet-stream";
  const bytes = new Uint8Array(await request.arrayBuffer());
  const sha256 = await sha256Hex(bytes);

  const r2Key = `tenants/${claims.tenantId}/projects/${claims.projectId}/runs/${claims.runId}/attempts/${claims.attemptId}/${safeName}`;
  await env.ARTIFACTS_BUCKET.put(r2Key, bytes, {
    httpMetadata: { contentType },
    customMetadata: { sha256, name: safeName, attemptId: claims.attemptId },
  });

  const downloadUrl = await signR2DownloadUrl({
    baseUrl: env.CONTROL_PLANE_CALLBACK_URL ?? origin,
    r2Key,
    ttlSec: 3600,
    secret: env.JWT_SIGNING_SECRET,
  });

  return Response.json(
    {
      id: `art_${claims.attemptId}_${safeName}`,
      name: safeName,
      r2Key,
      sha256,
      sizeBytes: bytes.byteLength,
      contentType,
      downloadUrl,
    },
    { status: 201 }
  );
}

async function handleListRunArtifacts(
  runId: string,
  env: Env,
  auth: AuthContext,
  origin: string
): Promise<Response> {
  const prefix = `tenants/${auth.tenantId}/projects/${auth.projectId}/runs/${runId}/attempts/`;
  const listed = await env.ARTIFACTS_BUCKET.list({ prefix, limit: 100 });
  const artifacts = await Promise.all(
    listed.objects.map(async (obj) => {
      const parts = obj.key.split("/");
      const name = parts[parts.length - 1] ?? obj.key;
      const downloadUrl = await signR2DownloadUrl({
        baseUrl: origin,
        r2Key: obj.key,
        ttlSec: 900,
        secret: env.JWT_SIGNING_SECRET,
      });
      return {
        name,
        r2Key: obj.key,
        sizeBytes: obj.size,
        uploadedAt: obj.uploaded.toISOString(),
        downloadUrl,
      };
    })
  );
  return Response.json({ runId, artifacts });
}

async function handleGetRunLogs(
  runId: string,
  env: Env,
  auth: AuthContext
): Promise<Response> {
  const prefix = `tenants/${auth.tenantId}/projects/${auth.projectId}/logs/${runId}/`;
  const listed = await env.ARTIFACTS_BUCKET.list({ prefix, limit: 50 });
  const entries: unknown[] = [];

  for (const objMeta of listed.objects) {
    const obj = await env.ARTIFACTS_BUCKET.get(objMeta.key);
    if (!obj) continue;
    const text = await obj.text();
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        entries.push(JSON.parse(trimmed));
      } catch {
        entries.push({ message: trimmed });
      }
    }
  }
  return Response.json({ runId, chunks: listed.objects.length, entries });
}

const ProgressSchema = LeaseHeartbeatItemSchema.pick({ progressPct: true, progressMessage: true });
const StepSchema = z.object({ stepKey: z.string().min(1), output: PayloadRefSchema });
const CompletionSchema = z.object({
  ok: z.boolean(),
  suspend: WorkflowWaitSchema.optional(),
  output: PayloadRefSchema.optional(),
  error: StructuredTaskErrorSchema.optional(),
});

function validOutputRef(output: PayloadRef | undefined, claims: ScopedTokenPayload): boolean {
  if (output?.kind !== "r2") return true;
  const prefix = `tenants/${claims.tenantId}/projects/${claims.projectId}/runs/${claims.runId}/attempts/${claims.attemptId}/`;
  const filename = output.r2Key.slice(prefix.length);
  return output.r2Key.startsWith(prefix) && /^[a-zA-Z0-9._-]+$/.test(filename) &&
    filename !== "." && filename !== "..";
}

async function handleAttemptCallback(
  request: Request,
  env: Env,
  pathname: string
): Promise<Response> {
  const bearer = extractBearer(request);
  if (!bearer) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const claims = await verifyScopedToken(bearer, env.JWT_SIGNING_SECRET);
  if (!claims || claims.scope !== "attempt:exec" || !claims.attemptId || !claims.leaseId) {
    return Response.json({ error: "Invalid attempt token" }, { status: 403 });
  }

  const parsed = parseRunId(claims.runId);
  const schedStub = getSchedulerStub(env, claims.projectId, claims.environment, parsed.shardId);
  const rawBody = request.body === null ? {} : await request.json().catch(() => null);
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) return badRequest("INVALID_REQUEST");

  if (pathname === "/v1/attempts/ack") {
    return schedStub.fetch("https://scheduler.internal/ack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runId: claims.runId,
        attemptId: claims.attemptId,
        leaseId: claims.leaseId,
      }),
    });
  }

  if (pathname === "/v1/attempts/heartbeat") {
    const progress = ProgressSchema.safeParse(rawBody);
    if (!progress.success) return badRequest("INVALID_PROGRESS");
    return schedStub.fetch("https://scheduler.internal/heartbeat-batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        leases: [
          {
            runId: claims.runId,
            attemptId: claims.attemptId,
            leaseId: claims.leaseId,
            ...progress.data,
          },
        ],
      }),
    });
  }

  if (pathname === "/v1/attempts/step") {
    const step = StepSchema.safeParse(rawBody);
    if (!step.success) return badRequest("INVALID_STEP");
    if (!validOutputRef(step.data.output, claims)) {
      return Response.json({ error: "OUTPUT_SCOPE_MISMATCH" }, { status: 403 });
    }
    return schedStub.fetch("https://scheduler.internal/step-commit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runId: claims.runId,
        attemptId: claims.attemptId,
        leaseId: claims.leaseId,
        ...step.data,
      }),
    });
  }

  const completion = CompletionSchema.safeParse(rawBody);
  if (!completion.success) return badRequest("INVALID_COMPLETION");
  if (!validOutputRef(completion.data.output, claims)) {
    return Response.json({ error: "OUTPUT_SCOPE_MISMATCH" }, { status: 403 });
  }
  const res = await schedStub.fetch("https://scheduler.internal/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runId: claims.runId,
      attemptId: claims.attemptId,
      leaseId: claims.leaseId,
      ...completion.data,
    }),
  });

  // Pull runners manage their own lifecycle. Older tokens lack the managed flag.
  if (claims.managed === false || !res.ok) return res;
  const instances = instanceNamespace(env, claims.sub);
  const instanceStub = instances.get(instances.idFromName(claims.sub));
  await instanceStub
    .fetch("https://instance.internal/attempt-finished", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attemptId: claims.attemptId }),
    })
    .catch(() => {});

  return res;
}

async function resolveReleaseRow(
  env: Env,
  auth: AuthContext,
  req: { preferredReleaseId?: string; taskContentHash?: string; releaseMode: string },
  defaultReleaseId: string | null
) {
  if (req.releaseMode !== "latest") {
    if (req.preferredReleaseId) {
      return env.CATALOG_DB.prepare(
        `SELECT release_id, status, manifest_json FROM releases
         WHERE release_id = ? AND project_id = ? AND environment = ?`
      )
        .bind(req.preferredReleaseId, auth.projectId, auth.environment)
        .first<{ release_id: string; status: string; manifest_json: string }>();
    }
    if (req.taskContentHash) {
      const byHash = await env.CATALOG_DB.prepare(
        `SELECT release_id, status, manifest_json FROM releases
         WHERE project_id = ? AND environment = ? AND task_content_hash = ?
         ORDER BY created_at_ms DESC LIMIT 1`
      )
        .bind(auth.projectId, auth.environment, req.taskContentHash)
        .first<{ release_id: string; status: string; manifest_json: string }>();
      if (byHash) return byHash;
    }
  }

  if (!defaultReleaseId) return null;
  return env.CATALOG_DB.prepare(
    `SELECT release_id, status, manifest_json FROM releases
     WHERE release_id = ? AND project_id = ? AND environment = ?`
  )
    .bind(defaultReleaseId, auth.projectId, auth.environment)
    .first<{ release_id: string; status: string; manifest_json: string }>();
}

async function handleLogIngest(request: Request, env: Env): Promise<Response> {
  const bearer = extractBearer(request);
  if (!bearer) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const claims = await verifyScopedToken(bearer, env.JWT_SIGNING_SECRET);
  if (!claims || claims.scope !== "attempt:exec") {
    return Response.json({ error: "Invalid attempt token" }, { status: 403 });
  }

  const parsed = StreamLogsRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Invalid log payload" }, { status: 400 });
  }
  const { runId, attemptId, entries } = parsed.data;
  if (claims.runId !== runId || claims.attemptId !== attemptId) {
    return Response.json({ error: "Attempt token scope mismatch" }, { status: 403 });
  }

  const ndjson = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const key = `tenants/${claims.tenantId}/projects/${claims.projectId}/logs/${runId}/${attemptId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.ndjson`;
  await env.ARTIFACTS_BUCKET.put(key, ndjson, {
    httpMetadata: { contentType: "application/x-ndjson" },
  });
  return Response.json({ ingested: entries.length, key }, { status: 202 });
}

async function authenticateRequest(request: Request, env: Env): Promise<AuthContext | null> {
  const token = extractBearer(request);
  if (!token) return null;

  const jwt = await verifyScopedToken(token, env.JWT_SIGNING_SECRET);
  if (jwt && jwt.scope === "run:read") {
    return {
      tenantId: jwt.tenantId,
      projectId: jwt.projectId,
      environment: jwt.environment,
      readOnlyRunId: jwt.runId,
    };
  }

  const keyHash = await sha256Hex(token);
  const row = await env.CATALOG_DB.prepare(
    `SELECT k.tenant_id, k.project_id, k.environment, k.scopes_json FROM api_keys k
     JOIN projects p ON p.project_id = k.project_id AND p.tenant_id = k.tenant_id
     JOIN environments e ON e.project_id = k.project_id AND e.environment = k.environment
     WHERE k.key_hash = ? AND k.status = 'active'`
  )
    .bind(keyHash)
    .first<{ tenant_id: string; project_id: string; environment: string; scopes_json: string }>();

  if (!row) return null;
  let scopes: unknown;
  try {
    scopes = JSON.parse(row.scopes_json);
  } catch {
    return null;
  }
  if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) return null;
  return {
    tenantId: row.tenant_id,
    projectId: row.project_id,
    environment: row.environment,
    scopes,
  };
}

function getSchedulerStub(
  env: Env,
  projectId: string,
  environment: string,
  shardId: number
): DurableObjectStub {
  const key = `${projectId}:${environment}:s${shardId}`;
  return env.SCHEDULER_DO.get(env.SCHEDULER_DO.idFromName(key));
}

function extractBearer(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
}
