import {
  RunnerToPoolMessageSchema,
  parseRunId,
  type ExecutePayload,
  type PoolToRunnerMessage,
  type RunnerToPoolMessage,
} from "@flaretask/protocol";
import { bypassLocalRunnerAuth, type Env } from "../env.js";
import { sha256Hex } from "../lib/auth.js";
import { POOL_DO_DDL } from "../lib/sql-schemas.js";

type RunnerIdentity = {
  runnerId: string;
  poolId: string;
  kind: "dev" | "self-hosted";
  tokenHash: string;
  sessionId?: string;
  devScope?: { projectId: string; environment: string };
};

type DemandRow = {
  ticket_id: string;
  run_id: string;
  project_id: string;
  environment: string;
  shard_id: number;
  task_id: string;
  release_id: string;
  concurrency_key: string | null;
  required_caps_json: string;
  priority: number;
  enqueued_at_ms: number;
};

type RunnerRow = {
  runner_id: string;
  runner_kind: string;
  session_id: string;
  arch: string;
  total_slots: number;
  free_slots: number;
  capabilities_json: string;
  dev_project_id: string | null;
  dev_environment: string | null;
  status: string;
  last_seen_ms: number;
};

function decodeBase64UrlString(b64url: string): string | null {
  try {
    const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

function extractWebSocketCredential(request: Request, url: URL): { token: string | null; negotiatedProtocol: string | null } {
  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const bearer = authHeader.slice("Bearer ".length).trim();
    if (bearer) return { token: bearer, negotiatedProtocol: null };
  }
  const rawProtocols = request.headers.get("sec-websocket-protocol");
  if (rawProtocols) {
    const parts = rawProtocols.split(",").map((p) => p.trim()).filter(Boolean);
    const hasV2 = parts.includes("flaretask.v2");
    const authProto = parts.find((p) => p.startsWith("flaretask-auth."));
    if (authProto) {
      const decoded = decodeBase64UrlString(authProto.slice("flaretask-auth.".length));
      if (decoded) {
        return { token: decoded, negotiatedProtocol: hasV2 ? "flaretask.v2" : authProto };
      }
    }
  }
  return { token: url.searchParams.get("token"), negotiatedProtocol: null };
}
/**
 * PoolDO (v0.2):
 * One DO per self-hosted (or dev) resource pool.
 * - Uses WebSocket Hibernation API (0 idle duration cost; 1 Agent = 1 WSS).
 * - Supports header / RFC 6455 subprotocol authentication (avoiding secret tokens in URL query strings).
 * - Supports multi-project fair scheduling across shared GPU/VPS pools.
 * - Aggregates batched heartbeats per SchedulerDO.
 * - Waits for SchedulerDO durable commit before acknowledging `complete` and freeing slots.
 * - Supports instant credential revocation via `/kick`.
 */
export class PoolDO {
  private initialized = false;
  private matching = false;
  private needsMatch = false;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env
  ) {}

  private ensureSchema(): void {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(POOL_DO_DDL);
    this.initialized = true;
  }

  /** Re-check the catalog at dispatch too, including for delayed and Cron runs. */
  private async authorize(identity: RunnerIdentity, demand?: DemandRow): Promise<boolean> {
    if (bypassLocalRunnerAuth(this.env)) return true;
    const { kind, poolId, runnerId, tokenHash } = identity;
    if (kind === "dev") {
      const scope = await this.env.CATALOG_DB.prepare(
        `SELECT k.project_id AS projectId, k.environment
         FROM api_keys k
         JOIN projects pr ON pr.project_id = k.project_id AND pr.tenant_id = k.tenant_id
         JOIN environments e ON e.project_id = k.project_id AND e.environment = k.environment
         JOIN resource_pools p ON p.tenant_id = k.tenant_id
         WHERE k.key_hash = ? AND k.status = 'active' AND p.pool_id = ? AND p.kind = 'dev'
           AND k.project_id IN (SELECT value FROM json_each(p.allowed_projects_json))
           AND EXISTS (SELECT 1 FROM json_each(k.scopes_json) WHERE value IN ('*', 'runners:connect'))`
      ).bind(tokenHash, poolId).first<{ projectId: string; environment: string }>();
      if (!scope || /^(prod|production)$/i.test(scope.environment)) return false;
      if (demand) {
        return scope.projectId === demand.project_id && scope.environment === demand.environment;
      }
      identity.devScope = scope;
      return true;
    }
    const allowed = await this.env.CATALOG_DB.prepare(
      `SELECT 1 FROM runners r
       JOIN resource_pools p ON p.pool_id = r.pool_id AND p.tenant_id = r.tenant_id
       JOIN projects pr ON pr.tenant_id = p.tenant_id
       WHERE r.runner_id = ? AND r.token_hash = ? AND r.status = 'active'
         AND r.runner_kind = 'self-hosted' AND p.pool_id = ? AND p.kind = 'self-hosted'
         AND pr.project_id IN (SELECT value FROM json_each(p.allowed_projects_json))
         AND pr.project_id = COALESCE(?, pr.project_id) LIMIT 1`
    ).bind(runnerId, tokenHash, poolId, demand?.project_id ?? null).first();
    return !!allowed;
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);

    // 1. WebSocket upgrade for Self-Hosted Agent or `cli dev` Pull Runner
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const runnerId = url.searchParams.get("runnerId") ?? request.headers.get("x-runner-id");
      const { token, negotiatedProtocol } = extractWebSocketCredential(request, url);
      const pool = /^\/v1\/pools\/([^/]+)\/connect$/.exec(url.pathname);
      if (!pool || !runnerId || runnerId.length > 128 || (!token && !bypassLocalRunnerAuth(this.env))) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      const poolId = decodeURIComponent(pool[1]!);
      const identity: RunnerIdentity = {
        runnerId,
        poolId,
        kind: poolId.startsWith("dev:") ? "dev" : "self-hosted",
        tokenHash: await sha256Hex(token ?? ""),
      };
      if (!(await this.authorize(identity))) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      if (this.ctx.getWebSockets(`runner:${runnerId}`).some((ws) => ws.readyState === WebSocket.OPEN)) {
        return Response.json({ error: "RUNNER_ALREADY_CONNECTED" }, { status: 409 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      // Tag the hibernated socket with runnerId so revocation/dispatch can target it after wakeup
      this.ctx.acceptWebSocket(server, [`runner:${runnerId}`]);
      server.serializeAttachment(identity);
      const upgradeHeaders = negotiatedProtocol ? { "sec-websocket-protocol": negotiatedProtocol } : undefined;
      return new Response(null, { status: 101, webSocket: client, ...(upgradeHeaders ? { headers: upgradeHeaders } : {}) });
    }

    // 2. Receive demand ticket from SchedulerDO
    if (request.method === "POST" && url.pathname === "/demands") {
      const demand = (await request.json()) as {
        ticketId: string;
        runId: string;
        projectId: string;
        environment: string;
        shardId: number;
        taskId: string;
        releaseId: string;
        concurrencyKey: string | null;
        requiredCaps: string[];
        priority: number;
      };
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO demands (
          ticket_id, run_id, project_id, environment, shard_id, task_id,
          release_id, concurrency_key, required_caps_json, priority, enqueued_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        demand.ticketId,
        demand.runId,
        demand.projectId,
        demand.environment,
        demand.shardId,
        demand.taskId,
        demand.releaseId,
        demand.concurrencyKey,
        JSON.stringify(demand.requiredCaps),
        demand.priority,
        Date.now()
      );
      this.ctx.waitUntil(this.matchAndDispatch());
      return Response.json({ accepted: true });
    }

    // 3. Forward cancel from SchedulerDO to active runner
    if (request.method === "POST" && url.pathname === "/cancel") {
      const body = (await request.json()) as {
        runId: string;
        attemptId: string;
        leaseId: string;
      };
      const slot = this.ctx.storage.sql
        .exec<{ runner_id: string; slot_id: string }>(
          `SELECT runner_id, slot_id FROM slot_assignments WHERE attempt_id = ?`,
          body.attemptId
        )
        .toArray()[0];

      if (slot) {
        this.sendToRunner(slot.runner_id, {
          type: "cancel",
          runId: body.runId,
          attemptId: body.attemptId,
          leaseId: body.leaseId,
          reason: "cancelled_by_user",
        });
      }
      return Response.json({ forwarded: Boolean(slot) });
    }

    // 4. Instant credential revocation: kill live hibernated WSS immediately
    if (request.method === "POST" && url.pathname === "/kick") {
      const { runnerId, reason } = (await request.json()) as {
        runnerId: string;
        reason?: string;
      };
      this.ctx.storage.sql.exec(
        `UPDATE runners SET status = 'revoked', free_slots = 0 WHERE runner_id = ?`,
        runnerId
      );
      const sockets = this.ctx.getWebSockets(`runner:${runnerId}`);
      for (const ws of sockets) {
        this.safeSend(ws, { type: "kick", reason: reason ?? "credential_revoked" });
        try {
          ws.close(4001, "credential_revoked");
        } catch {
          // ignore close race
        }
      }
      return Response.json({ kickedSockets: sockets.length });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSchema();
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      ws.close(4002, "invalid_protocol_frame");
      return;
    }
    const parsed = RunnerToPoolMessageSchema.safeParse(frame);
    if (!parsed.success) {
      ws.close(4002, "invalid_protocol_frame");
      return;
    }

    const msg: RunnerToPoolMessage = parsed.data;
    const identity = ws.deserializeAttachment() as RunnerIdentity | null;
    if (
      !identity ||
      ("runnerId" in msg && msg.runnerId !== identity.runnerId) ||
      (msg.type === "register"
        ? identity.sessionId || msg.runnerKind !== identity.kind ||
          (identity.devScope && (msg.devScope?.projectId !== identity.devScope.projectId ||
            msg.devScope?.environment !== identity.devScope.environment))
        : !identity.sessionId || ("sessionId" in msg && msg.sessionId !== identity.sessionId))
    ) {
      ws.close(4003, "runner_identity_mismatch");
      return;
    }
    const now = Date.now();

    switch (msg.type) {
      case "register": {
        // Hard safety guard: `cli dev` runners can NEVER bind to production environments
        if (
          msg.runnerKind === "dev" &&
          (!msg.devScope || /^(prod|production)$/i.test(msg.devScope.environment))
        ) {
          this.safeSend(ws, { type: "kick", reason: "dev_runner_forbidden_in_production" });
          ws.close(4003, "dev_runner_forbidden_in_production");
          return;
        }

        identity.sessionId = msg.sessionId;
        ws.serializeAttachment(identity);
        // A reconnect can resume an existing attempt. Only its initial capacity
        // report may reconcile slots left by the previous socket.
        this.ctx.storage.sql.exec(
          "UPDATE slot_assignments SET state = 'draining' WHERE runner_id = ?", msg.runnerId
        );
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO runners (
            runner_id, runner_kind, session_id, arch, total_slots, free_slots,
            capabilities_json, dev_project_id, dev_environment, status, last_seen_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?)`,
          msg.runnerId,
          msg.runnerKind,
          msg.sessionId,
          msg.arch,
          msg.totalSlots,
          msg.totalSlots,
          JSON.stringify(msg.capabilities),
          msg.devScope?.projectId ?? null,
          msg.devScope?.environment ?? null,
          now
        );

        // Clean up stale offline runners & orphaned draining slot assignments older than 24h
        const staleCutoff = now - 86_400_000;
        this.ctx.storage.sql.exec(
          "DELETE FROM slot_assignments WHERE state = 'draining' AND assigned_at_ms < ?",
          staleCutoff
        );
        this.ctx.storage.sql.exec(
          "DELETE FROM runners WHERE status = 'offline' AND last_seen_ms < ? AND runner_id != ?",
          staleCutoff,
          msg.runnerId
        );

        this.setReportedCapacity(msg.runnerId, msg.sessionId, msg.totalSlots, now);
        this.safeSend(ws, {
          type: "registered",
          sessionId: msg.sessionId,
          heartbeatIntervalSec: 15,
          killOrphans: [],
        });
        await this.matchAndDispatch();
        break;
      }

      case "reportCapacity": {
        const previous = this.ctx.storage.sql.exec<{ attempt_id: string; lease_id: string }>(
          "SELECT attempt_id, lease_id FROM slot_assignments WHERE runner_id = ? AND state = 'draining'",
          msg.runnerId
        ).toArray();
        for (const slot of previous) {
          const resumed = msg.activeAttempts.some(a => a.attemptId === slot.attempt_id && a.leaseId === slot.lease_id);
          this.ctx.storage.sql.exec(
            resumed ? "UPDATE slot_assignments SET state = 'running' WHERE attempt_id = ?"
              : "DELETE FROM slot_assignments WHERE attempt_id = ?", slot.attempt_id
          );
        }
        this.setReportedCapacity(msg.runnerId, msg.sessionId, msg.freeSlots, now);

        // Reconcile reported active attempts against known slot assignments; kill unknown orphans
        const known = new Set(
          this.ctx.storage.sql
            .exec<{ attempt_id: string }>(
              `SELECT attempt_id FROM slot_assignments WHERE runner_id = ?`,
              msg.runnerId
            )
            .toArray()
            .map((r) => r.attempt_id)
        );
        for (const active of msg.activeAttempts) {
          if (!known.has(active.attemptId)) {
            this.safeSend(ws, {
              type: "cancel",
              runId: active.runId,
              attemptId: active.attemptId,
              leaseId: active.leaseId,
              reason: "orphan_reconcile_kill",
            });
          }
        }
        await this.matchAndDispatch();
        break;
      }

      case "ack": {
        const slot = this.getSlot(msg, identity.runnerId);
        if (!slot) return;
        this.ctx.storage.sql.exec(
          `UPDATE slot_assignments SET state = 'running' WHERE attempt_id = ?`,
          msg.attemptId
        );
        const sched = this.getSchedulerStub(slot.project_id, slot.environment, slot.shard_id);
        await sched.fetch("https://scheduler.internal/ack", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            runId: msg.runId,
            attemptId: msg.attemptId,
            leaseId: msg.leaseId,
          }),
        });
        break;
      }

      case "heartbeatBatch": {
        this.ctx.storage.sql.exec(
          `UPDATE runners SET last_seen_ms = ? WHERE runner_id = ?`,
          now,
          msg.runnerId
        );
        // Group heartbeats by target SchedulerDO so 1 runner session produces at most 1 RPC per project+env
        const grouped = new Map<string, typeof msg.leases>();
        for (const item of msg.leases) {
          const slot = this.getSlot(item, identity.runnerId);
          if (!slot) continue;
          const key = `${slot.project_id}:${slot.environment}:s${slot.shard_id}`;
          const arr = grouped.get(key) ?? [];
          arr.push(item);
          grouped.set(key, arr);
        }

        const aggregatedResults: Extract<PoolToRunnerMessage, { type: "heartbeatResult" }>["results"] = [];
        for (const [key, leases] of grouped.entries()) {
          const schedStub = this.env.SCHEDULER_DO.get(this.env.SCHEDULER_DO.idFromName(key));
          const res = await schedStub.fetch("https://scheduler.internal/heartbeat-batch", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ leases }),
          });
          if (res.ok) {
            const data = (await res.json()) as {
              results: Extract<PoolToRunnerMessage, { type: "heartbeatResult" }>["results"];
            };
            aggregatedResults.push(...data.results);
          }
        }
        this.safeSend(ws, { type: "heartbeatResult", results: aggregatedResults });
        break;
      }

      case "stepCommit": {
        const slot = this.getSlot(msg, identity.runnerId);
        if (!slot) return;
        const sched = this.getSchedulerStub(slot.project_id, slot.environment, slot.shard_id);
        await sched.fetch("https://scheduler.internal/step-commit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            runId: msg.runId,
            attemptId: msg.attemptId,
            leaseId: msg.leaseId,
            stepKey: msg.stepKey,
            output: msg.output,
          }),
        });
        break;
      }

      case "complete": {
        // CRITICAL INVARIANT: Wait for SchedulerDO durable commit BEFORE replying `completeAck` and releasing slot!
        const slot = this.getSlot(msg, identity.runnerId);
        if (!slot) {
          this.safeSend(ws, {
            type: "completeAck",
            runId: msg.runId,
            attemptId: msg.attemptId,
            accepted: false,
            reason: "unknown_slot_assignment",
          });
          return;
        }

        const sched = this.getSchedulerStub(slot.project_id, slot.environment, slot.shard_id);
        const res = await sched.fetch("https://scheduler.internal/complete", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            runId: msg.runId,
            attemptId: msg.attemptId,
            leaseId: msg.leaseId,
            ok: msg.ok,
            suspend: msg.suspend,
            output: msg.output,
            error: msg.error,
          }),
        });
        const body = (await res.json()) as { accepted?: boolean; reason?: string };

        // A concurrent duplicate completion must not free the same slot twice.
        this.releaseSlot(msg.attemptId, slot.runner_id);

        this.safeSend(ws, {
          type: "completeAck",
          runId: msg.runId,
          attemptId: msg.attemptId,
          accepted: Boolean(body.accepted),
          reason: body.reason,
        });

        await this.matchAndDispatch();
        break;
      }

      case "cancelAck": {
        const slot = this.getSlot(msg, identity.runnerId);
        if (slot && msg.terminated) {
          const sched = this.getSchedulerStub(slot.project_id, slot.environment, slot.shard_id);
          await sched.fetch("https://scheduler.internal/cancel-confirmed", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              runId: msg.runId,
              attemptId: msg.attemptId,
              leaseId: msg.leaseId,
            }),
          });
          this.releaseSlot(msg.attemptId, slot.runner_id);
          await this.matchAndDispatch();
        }
        break;
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.ensureSchema();
    const identity = ws.deserializeAttachment() as RunnerIdentity | null;
    if (identity?.sessionId) {
      this.ctx.storage.sql.exec(
        `UPDATE runners SET status = 'offline', free_slots = 0
         WHERE runner_id = ? AND session_id = ? AND status = 'online'`,
        identity.runnerId, identity.sessionId
      );
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /**
   * Fair multi-project scheduling loop:
   * Picks the least-recently-dispatched project with pending demands so one noisy project
   * cannot starve other projects sharing the same self-hosted GPU/VPS pool.
   */
  private async matchAndDispatch(): Promise<void> {
    // Authorization and lease grants are asynchronous. A second incoming ticket
    // must not start another loop using the same snapshot of available slots.
    this.needsMatch = true;
    if (this.matching) return;
    this.matching = true;
    try {
      do {
        this.needsMatch = false;
        await this.dispatchAvailable();
      } while (this.needsMatch);
    } finally {
      this.matching = false;
    }
  }

  private releaseSlot(attemptId: string, runnerId: string): void {
    const released = this.ctx.storage.sql.exec(
      "DELETE FROM slot_assignments WHERE attempt_id = ? AND runner_id = ? RETURNING slot_id",
      attemptId, runnerId
    ).toArray();
    if (released.length) {
      this.ctx.storage.sql.exec(
        "UPDATE runners SET free_slots = MIN(total_slots, free_slots + 1) WHERE runner_id = ? AND status = 'online'",
        runnerId
      );
    }
  }

  private setReportedCapacity(runnerId: string, sessionId: string, free: number, now: number): void {
    // The runner can send a capacity frame just before it receives an assignment.
    this.ctx.storage.sql.exec(
      `UPDATE runners SET free_slots = MAX(0, MIN(?, total_slots -
         (SELECT COUNT(*) FROM slot_assignments WHERE runner_id = ?))), last_seen_ms = ?
       WHERE runner_id = ? AND session_id = ? AND status = 'online'`,
      free, runnerId, now, runnerId, sessionId
    );
  }

  private async dispatchAvailable(): Promise<void> {
    const runners = this.ctx.storage.sql
      .exec<RunnerRow>(
        `SELECT * FROM runners WHERE status = 'online' AND free_slots > 0 ORDER BY free_slots DESC`
      )
      .toArray();
    if (runners.length === 0) return;

    for (const runner of runners) {
      const socket = this.ctx.getWebSockets(`runner:${runner.runner_id}`).find(
        (ws) => ws.readyState === WebSocket.OPEN && ws.deserializeAttachment()?.sessionId === runner.session_id
      );
      if (!socket) continue;
      const identity = socket.deserializeAttachment() as RunnerIdentity;
      const runnerCaps = new Set(JSON.parse(runner.capabilities_json) as string[]);

      const skippedTickets = new Set<string>();
      while (socket.readyState === WebSocket.OPEN && this.ctx.storage.sql.exec(
        "SELECT 1 FROM runners WHERE runner_id = ? AND session_id = ? AND status = 'online' AND free_slots > 0",
        runner.runner_id, runner.session_id
      ).toArray().length > 0) {
        const demand = this.pickNextFairDemand(runner, runnerCaps, skippedTickets);
        if (!demand) break;

        if (!(await this.authorize(identity, demand))) {
          skippedTickets.add(demand.ticket_id);
          continue;
        }
        if (socket.readyState !== WebSocket.OPEN) break;

        const slotId = `${runner.runner_id}:slot:${crypto.randomUUID().slice(0, 8)}`;
        const sched = this.getSchedulerStub(demand.project_id, demand.environment, demand.shard_id);
        const grantRes = await sched.fetch("https://scheduler.internal/grant-lease", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            runId: demand.run_id,
            runnerId: runner.runner_id,
            slotId,
            runnerArch: runner.arch,
            runnerKind: runner.runner_kind,
          }),
        });

        if (!grantRes.ok) {
          const errBody = await grantRes.json<{ error?: string }>().catch(() => null);
          if (grantRes.status === 409 && errBody?.error === "CONCURRENCY_LIMIT_REACHED") {
            // Keep ticket in demands so it dispatches immediately when concurrency unblocks,
            // while allowing this runner to serve other unblocked demands right now!
            skippedTickets.add(demand.ticket_id);
            continue;
          }
          // Run already cancelled, deleted, or leased elsewhere -> discard obsolete ticket
          this.ctx.storage.sql.exec(`DELETE FROM demands WHERE ticket_id = ?`, demand.ticket_id);
          continue;
        }

        this.ctx.storage.sql.exec(`DELETE FROM demands WHERE ticket_id = ?`, demand.ticket_id);

        const { executePayload } = (await grantRes.json()) as { executePayload: ExecutePayload };
        if (socket.readyState !== WebSocket.OPEN) break;
        const now = Date.now();

        this.ctx.storage.sql.exec(
          `INSERT INTO slot_assignments (
            slot_id, runner_id, run_id, attempt_id, lease_id, project_id, environment, shard_id, state, assigned_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'leased', ?)`,
          slotId,
          runner.runner_id,
          executePayload.runId,
          executePayload.attemptId,
          executePayload.leaseId,
          demand.project_id,
          demand.environment,
          parseRunId(executePayload.runId).shardId,
          now
        );

        this.ctx.storage.sql.exec(
          `UPDATE runners SET free_slots = MAX(0, free_slots - 1) WHERE runner_id = ? AND session_id = ?`,
          runner.runner_id, runner.session_id
        );
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO project_fair_cursor (project_id, last_dispatched_at_ms) VALUES (?, ?)`,
          demand.project_id,
          now
        );

        // Never broadcast payloads or secrets to unregistered or replacement sockets.
        this.safeSend(socket, {
          type: "execute",
          payload: executePayload,
        });
      }
    }
  }

  private pickNextFairDemand(
    runner: RunnerRow,
    runnerCaps: Set<string>,
    skippedTickets?: Set<string>
  ): DemandRow | null {
    const candidates = this.ctx.storage.sql
      .exec<DemandRow>(
        `SELECT d.*
         FROM demands d
         LEFT JOIN project_fair_cursor c ON c.project_id = d.project_id
         ORDER BY COALESCE(c.last_dispatched_at_ms, 0) ASC, d.priority DESC, d.enqueued_at_ms ASC
         LIMIT 50`
      )
      .toArray();

    for (const d of candidates) {
      if (skippedTickets?.has(d.ticket_id)) continue;
      // Dev runners ONLY receive demands matching their exact non-prod project+env scope
      if (runner.runner_kind === "dev") {
        if (d.project_id !== runner.dev_project_id || d.environment !== runner.dev_environment) {
          continue;
        }
      }
      const reqCaps = JSON.parse(d.required_caps_json) as string[];
      if (reqCaps.every((c) => runnerCaps.has(c))) {
        return d;
      }
    }
    return null;
  }

  private getSlot(item: { attemptId: string; runId: string; leaseId: string }, runnerId: string) {
    return this.ctx.storage.sql
      .exec<{
        slot_id: string;
        runner_id: string;
        project_id: string;
        environment: string;
        shard_id: number;
      }>(
        `SELECT slot_id, runner_id, project_id, environment, shard_id
         FROM slot_assignments WHERE attempt_id = ? AND run_id = ? AND lease_id = ? AND runner_id = ?`,
        item.attemptId, item.runId, item.leaseId, runnerId
      )
      .toArray()[0];
  }

  private getSchedulerStub(projectId: string, environment: string, shardId: number): DurableObjectStub {
    const key = `${projectId}:${environment}:s${shardId}`;
    return this.env.SCHEDULER_DO.get(this.env.SCHEDULER_DO.idFromName(key));
  }

  private sendToRunner(runnerId: string, msg: PoolToRunnerMessage): void {
    const sockets = this.ctx.getWebSockets(`runner:${runnerId}`);
    for (const ws of sockets) {
      this.safeSend(ws, msg);
    }
  }

  private safeSend(ws: WebSocket, msg: PoolToRunnerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket closed before send; heartbeat/lease timeout handles recovery
    }
  }
}
