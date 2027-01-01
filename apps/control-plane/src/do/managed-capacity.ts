import type { Env } from "../env.js";

// The signed attempt subject and active_runner_id survive a Worker rollout. Never
// use today's dispatch setting to route a cancellation or completion for an old run.
const PREFIX = "ft-managed-v2/";
export function managedKey(parts: string[], shard: number, slot: number): string {
  return PREFIX + JSON.stringify([...parts, shard, slot]);
}

export function instanceNamespace(env: Env, key: string): DurableObjectNamespace {
  return key.startsWith(PREFIX) ? env.MANAGED_INSTANCE_DO : env.INSTANCE_DO;
}

const START_WINDOW_MS = 45_000;
const START_GRACE_MS = 1_000;

export interface ManagedReservation {
  startByMs: number;
  // Older coordinators return only the deadline during a rolling update.
  reservationId?: string;
}

/**
 * A slot counts against the application cap until its VM has stopped. Each
 * dispatch owns a separate startup guard. Settling it only permits an idle
 * check under pressure, never an unconditional transfer to another tenant.
 */
export class ManagedCapacityDO {
  // The same slot may be reserved, started and settled while an idle probe
  // is awaiting its reply. Invalidate that reply even within the same ms.
  private readonly probing = new Map<string, { superseded: boolean }>();

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS reservations (name TEXT PRIMARY KEY, start_by INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS pending_starts (id TEXT PRIMARY KEY, name TEXT NOT NULL, expires INTEGER NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS starts_by_name ON pending_starts(name)");
    sql.exec("CREATE INDEX IF NOT EXISTS starts_by_expiry ON pending_starts(expires)");
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const sql = this.ctx.storage.sql;
    if (request.method !== "POST") return new Response(null, { status: 400 });
    if (path === "/settle") {
      const receipt = await request.json<{ name: string; reservationId: string }>().catch(() => null);
      if (typeof receipt?.name !== "string" || !receipt.name.startsWith(PREFIX) ||
          typeof receipt.reservationId !== "string" || !receipt.reservationId) {
        return new Response(null, { status: 400 });
      }
      sql.exec("DELETE FROM pending_starts WHERE id = ? AND name = ?", receipt.reservationId, receipt.name);
      return new Response(null, { status: 204 });
    }
    const limit = Number(this.env.MANAGED_MAX_INSTANCES);
    if (!Number.isSafeInteger(limit) || limit < 1) {
      return Response.json({ error: "INVALID_MANAGED_MAX_INSTANCES" }, { status: 503 });
    }
    const name = await request.text();
    if (path !== "/reserve" || !name.startsWith(PREFIX)) return new Response(null, { status: 400 });
    const busy = () => new Response(null, { status: 429 });
    const full = () => sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM reservations").one().n >= limit;
    sql.exec("DELETE FROM pending_starts WHERE expires < ?", Date.now());
    const existing = sql.exec("SELECT 1 FROM reservations WHERE name = ?", name).toArray().length;
    if (!existing && full()) {
      // Keep the pre-upgrade start_by fence until it expires. New launches
      // instead have independently settled or expiring rows in pending_starts.
      const candidate = sql.exec<{ name: string }>(
        `SELECT name FROM reservations r WHERE start_by < ?
           AND NOT EXISTS (SELECT 1 FROM pending_starts p WHERE p.name = r.name)
         ORDER BY start_by LIMIT 1`, Date.now() - START_GRACE_MS
      ).toArray()[0];
      if (!candidate || this.probing.has(candidate.name)) return busy();

      const probe = { superseded: false };
      this.probing.set(candidate.name, probe);
      let running: boolean | undefined;
      try {
        const response = await this.env.MANAGED_INSTANCE_DO.getByName(candidate.name)
          .fetch("https://instance.internal/reclaim-idle", { method: "POST" });
        if (response.ok) running = (await response.json<{ running: boolean }>()).running;
      } catch {
        // A lost reply is not proof that the VM stopped.
      } finally {
        this.probing.delete(candidate.name);
      }
      if (probe.superseded) return busy();
      if (running !== false) {
        // Avoid keeping an unreachable VM awake with continuous probes.
        const idleSec = Math.max(15, Number(this.env.DEFAULT_SLEEP_AFTER_SEC) || 60);
        const retryMs = running === true ? 250 : (idleSec + 30) * 1_000;
        // Sort recently busy slots behind unprobed ones so an active VM
        // cannot starve a different idle slot. The query adds legacy grace.
        sql.exec("UPDATE reservations SET start_by = ? WHERE name = ?",
          Date.now() + retryMs - START_GRACE_MS, candidate.name);
        return busy();
      }
      sql.exec("DELETE FROM reservations WHERE name = ?", candidate.name);
      if (full()) return busy();
    }

    const inFlight = this.probing.get(name);
    if (inFlight) inFlight.superseded = true;
    const startByMs = Date.now() + START_WINDOW_MS;
    const reservationId = crypto.randomUUID();
    sql.exec("INSERT OR IGNORE INTO reservations(name, start_by) VALUES (?, 0)", name);
    sql.exec("INSERT INTO pending_starts(id, name, expires) VALUES (?, ?, ?)",
      reservationId, name, startByMs + START_GRACE_MS);
    return Response.json({ startByMs, reservationId });
  }
}
