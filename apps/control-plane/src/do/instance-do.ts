import type { ExecutePayload } from "@flaretask/protocol";
import type { Env } from "../env.js";
import { signR2DownloadUrl } from "../lib/crypto.js";

const ACTIVE_ATTEMPTS_KEY = "active_attempts";
const KEEPALIVE_INTERVAL_MS = 30_000;
const ACTIVE_INACTIVITY_TIMEOUT_MS = 120_000;
const SUPERVISOR_R2_KEY = "platform/supervisor/runtime-supervisor.mjs";

/**
 * Extended type surface for Cloudflare Containers `scheduling_policy: "durable_object"`,
 * which exposes `ctx.container.images` and accepts `{ image, instance }` in `start()`.
 */
interface DurableObjectScheduledContainer extends Container {
  images?: Record<string, unknown>;
  start(
    options?: ContainerStartupOptions & {
      image?: unknown;
      instance?: string;
    }
  ): void;
}

const BOOT_SCRIPT = `fetch(process.env.SUPERVISOR_BOOT_URL).then(r=>{if(!r.ok)throw new Error('boot '+r.status);return r.text()}).then(s=>{if(process.env.SUPERVISOR_SHA256&&require('node:crypto').createHash('sha256').update(s).digest('hex')!==process.env.SUPERVISOR_SHA256.toLowerCase())throw new Error('supervisor sha256 mismatch');require('node:fs').writeFileSync('/tmp/sup.mjs',s);return import('/tmp/sup.mjs')}).catch(e=>{console.error(e);process.exit(1)})`;
const READY_TIMEOUT_MS = 25_000;
const FORWARD_TIMEOUT_MS = 10_000;

type ExecuteRequest = {
  executePayload: ExecutePayload;
  schedulerKey: string;
  secrets?: Record<string, string>;
  callbackBaseUrl?: string;
  startByMs?: number;
};
type ActiveAttempts = Record<string, number>;
type AttemptUpdate =
  | { kind: "start"; attemptId: string; expiresAt: number }
  | { kind: "finish"; attemptId: string; idleHintSec?: number }
  | { kind: "exit"; generation: number }
  | { kind: "alarm" | "startup-failed" };
class StartDeadlineExceeded extends Error {}

// Bound even a port fetch that does not reject immediately when its signal is aborted.
async function boundedFetch(
  send: (request: Request) => Promise<Response>,
  url: string,
  timeoutMs: number,
  init?: RequestInit
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Supervisor request timed out"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([send(new Request(url, { ...init, signal: controller.signal })), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Legacy Container application. Existing attempts still finish on this namespace. */
export class InstanceDO {
  protected readonly useNamedImage: boolean = false;
  private starting?: Promise<void>;
  private stateTail: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private dispatches = 0;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env
  ) {
    // The native inactivity setting does not survive a Durable Object restart.
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        const active = await ctx.storage.get<ActiveAttempts>(ACTIVE_ATTEMPTS_KEY);
        const timeout = Object.keys(active ?? {}).length ? ACTIVE_INACTIVITY_TIMEOUT_MS : this.idleTimeout();
        await container.setInactivityTimeout(timeout);
      });
    }
  }

  private idleTimeout(hintSec?: number): number {
    const defaultSec = Math.max(15, Number(this.env.DEFAULT_SLEEP_AFTER_SEC || "60"));
    if (typeof hintSec === "number" && Number.isFinite(hintSec) && hintSec > 0) {
      return Math.min(defaultSec, Math.max(5, Math.round(hintSec))) * 1000;
    }
    return defaultSec * 1000;
  }

  // Polling a live DO resets Cloudflare's inactivity timer. Under pressure,
  // reclaim only after both the durable ledger and the supervisor agree.
  private async reclaimIdle(): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const busy = () => Response.json({ running: true });
      // Ask Capacity to back off long enough for an unhealthy VM to sleep.
      const unknown = () => Response.json({ running: true }, { status: 503 });
      const { container, storage } = this.ctx;
      if (this.starting || this.dispatches) return busy();
      if (container ? !container.running : !this.env.LOCAL_SUPERVISOR_URL) return Response.json({ running: false });
      try {
        const active = await storage.get<ActiveAttempts>(ACTIVE_ATTEMPTS_KEY);
        if (Object.keys(active ?? {}).length) return busy();
        // Multiple local instances share one supervisor. Only this ledger is per instance.
        if (!container) return Response.json({ running: false });
        const port = container.getTcpPort(8080);
        let count: unknown;
        // Include reading the body in the deadline. Headers alone do not prove health.
        await boundedFetch(async req => {
          const res = await port.fetch(req);
          if (res.ok) {
            const health = await res.json<{ ok?: boolean; activeAttempts?: unknown }>();
            if (health.ok === undefined || health.ok === true) count = health.activeAttempts;
          }
          return res;
        }, "http://localhost:8080/healthz", 2_000);
        if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return unknown();
        if (count > 0) return busy();
        await container.destroy();
        return Response.json({ running: container.running });
      } catch {
        return unknown();
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (this.useNamedImage && request.method === "GET" && url.pathname === "/container-status") {
      return Response.json({ running: Boolean(this.starting || this.ctx.container?.running) });
    }
    if (this.useNamedImage && request.method === "POST" && url.pathname === "/reclaim-idle") {
      return this.reclaimIdle();
    }
    if (request.method === "POST" && url.pathname === "/execute") {
      this.dispatches++;
      try {
        return await this.handleExecute(await request.json() as ExecuteRequest);
      } catch (error) {
        if (!(error instanceof StartDeadlineExceeded)) throw error;
        return Response.json({ accepted: false, reason: "CONTAINER_START_DEADLINE_EXCEEDED" }, { status: 409 });
      } finally {
        this.dispatches--;
      }
    }
    if (request.method === "POST" && url.pathname === "/attempt-finished") {
      const { attemptId, idleHintSec } = await request.json() as { attemptId: string; idleHintSec?: number };
      const { remainingActive } = await this.updateAttempts({ kind: "finish", attemptId, idleHintSec });
      if (remainingActive === 0) this.notifyCapacityIdle();
      return Response.json({ remainingActive });
    }
    if (request.method === "POST" && url.pathname === "/cancel") {
      const body = await request.text();
      const response = await this.forwardToSupervisor("/cancel", body);
      if (!response.ok) return response;
      let cancel: { attemptId?: unknown; leaseId?: unknown } | null;
      try {
        cancel = JSON.parse(body);
      } catch {
        return response;
      }
      if (typeof cancel?.attemptId !== "string" || !cancel.attemptId ||
          typeof cancel.leaseId !== "string" || !cancel.leaseId) return response;
      // The supervisor verifies both IDs before confirming termination. A racing
      // completion may already have removed the same entry, so finish is idempotent.
      const result = await response.clone().json<{ terminated?: unknown }>().catch(() => null);
      if (result?.terminated === true) {
        const { remainingActive } = await this.updateAttempts({ kind: "finish", attemptId: cancel.attemptId });
        if (remainingActive === 0) this.notifyCapacityIdle();
      }
      return response;
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.updateAttempts({ kind: "alarm" });
  }

  // Serialize read-modify-write and timer changes only. Supervisor requests can interleave
  // with other requests, including completion callbacks for the same instance.
  private updateAttempts(action: AttemptUpdate) {
    const op = this.stateTail.then(async () => {
      const { storage, container } = this.ctx;
      const active = (await storage.get<ActiveAttempts>(ACTIVE_ATTEMPTS_KEY)) ?? {};
      const before = Object.keys(active).length;
      const unchanged = { remainingActive: before, added: false };
      if (action.kind === "exit" && (action.generation !== this.generation || container?.running)) return unchanged;
      if (action.kind === "start") {
        if (container && !container.running) throw new Error("Container stopped before dispatch");
        if (Object.hasOwn(active, action.attemptId)) return unchanged;
        active[action.attemptId] = action.expiresAt;
      } else if (action.kind === "finish") {
        if (!Object.hasOwn(active, action.attemptId)) return unchanged;
        delete active[action.attemptId];
      } else {
        for (const [id, expiry] of Object.entries(active)) {
          if (expiry <= Date.now() || (container && !container.running)) delete active[id];
        }
      }

      const count = Object.keys(active).length;
      if (before !== count) await storage.put(ACTIVE_ATTEMPTS_KEY, active);
      if (count > 0) {
        if (action.kind === "alarm" || !before) {
          await storage.setAlarm(Date.now() + KEEPALIVE_INTERVAL_MS);
          if (container?.running) await container.setInactivityTimeout(ACTIVE_INACTIVITY_TIMEOUT_MS);
        }
      } else {
        await storage.deleteAlarm();
        // A queued alarm or repeated completion must not extend an already idle container.
        if (container?.running && (before || action.kind === "startup-failed")) {
          const hint = action.kind === "finish" ? action.idleHintSec : undefined;
          await container.setInactivityTimeout(this.idleTimeout(hint));
        }
      }
      return { remainingActive: count, added: count > before };
    });
    this.stateTail = op.catch(() => {});
    return op;
  }

  private async handleExecute(input: ExecuteRequest): Promise<Response> {
    const { executePayload: payload } = input;
    const callbackBaseUrl = input.callbackBaseUrl ?? this.env.CONTROL_PLANE_CALLBACK_URL ?? "https://control-plane.internal";
    const container = this.ctx.container as DurableObjectScheduledContainer | undefined;
    if (container) {
      const deadline = this.useNamedImage ? input.startByMs : undefined;
      if (!container.running && deadline !== undefined && Date.now() >= deadline) throw new StartDeadlineExceeded();
      const rawKey = payload.runtimeProfile.replaceAll("-", "_");
      // Worker tasks falling back to Container (e.g. older pinned release drain or no WORKER_EXECUTOR)
      // transparently run on the standard Node Container runtime.
      const key = rawKey === "worker" ? "node24_slim" : rawKey;
      // The built-in Node image needs no Dockerfile or registry. Only the
      // operator can opt in, never a task or a caller supplying an image URL.
      const managed = this.env.MANAGED_BASE_IMAGE === "cloudflare/debian-trixie" &&
        (key === "node22_slim" || key === "node24_slim");
      const image = this.useNamedImage
        ? managed
          ? this.env.MANAGED_BASE_IMAGE
          : container.images?.[key] ?? (rawKey === "worker" ? container.images?.["node22_slim"] : undefined)
        : undefined;
      if (this.useNamedImage && image == null) {
        return Response.json({ accepted: false, reason: "CONTAINER_IMAGE_NOT_CONFIGURED", imageKey: key }, { status: 503 });
      }
      this.starting ??= this.ensureReady(container, payload, callbackBaseUrl, image, deadline)
        .catch(async (error) => {
          // Cleanup can also fail when the VM never started. Preserve the original cause.
          await this.updateAttempts({ kind: "startup-failed" }).catch(() => {});
          throw error;
        })
        .finally(() => { this.starting = undefined; });
      try {
        await this.starting;
      } catch (error) {
        if (!this.useNamedImage || error instanceof StartDeadlineExceeded) throw error;
        // Only startup is known to precede the supervisor POST. A failed forward
        // can still have delivered the attempt. Never return signed boot URLs or raw errors.
        const reason = error instanceof Error && /\bimage not found\b/i.test(error.message)
          ? "CONTAINER_IMAGE_NOT_FOUND" : "CONTAINER_START_FAILED";
        return Response.json({ accepted: false, reason }, { status: 503 });
      }
    }

    // Do not reserve a long-lived attempt until the supervisor has passed readiness.
    let cleanup = true;
    try {
      const { added } = await this.updateAttempts({
        kind: "start", attemptId: payload.attemptId, expiresAt: Date.now() + (payload.timeoutSec + 120) * 1000,
      });
      // A rejected duplicate does not own the original request's reservation.
      cleanup = added;
      const response = await this.forwardToSupervisor("/execute", JSON.stringify({
        executePayload: payload,
        schedulerKey: input.schedulerKey,
        secrets: input.secrets,
        callbackBaseUrl,
        ...(this.env.LOCAL_SUPERVISOR_ENTRY_PATH ? { entryModulePath: this.env.LOCAL_SUPERVISOR_ENTRY_PATH } : {}),
      }));
      if (response.ok) cleanup = false;
      return response;
    } finally {
      if (cleanup) await this.updateAttempts({ kind: "finish", attemptId: payload.attemptId });
    }
  }

  private notifyCapacityIdle(): void {
    if (!this.useNamedImage || !this.env.MANAGED_CAPACITY_DO) return;
    const p = this.env.MANAGED_CAPACITY_DO
      .getByName("application")
      .fetch("https://capacity.internal/notify-idle", { method: "POST", body: "{}" })
      .catch(() => {});
    if (typeof this.ctx.waitUntil === "function") {
      this.ctx.waitUntil(p);
    }
  }

  private async ensureReady(
    container: DurableObjectScheduledContainer,
    payload: ExecutePayload,
    callbackBaseUrl: string,
    image: unknown,
    startByMs?: number
  ): Promise<void> {
    if (!container.running) {
      // The previous VM may have stopped before its exit notification or alarm ran.
      await this.updateAttempts({ kind: "exit", generation: this.generation });
      const bootUrl = await signR2DownloadUrl({
        baseUrl: callbackBaseUrl,
        r2Key: SUPERVISOR_R2_KEY,
        ttlSec: 900,
        secret: this.env.JWT_SIGNING_SECRET,
      });
      if (startByMs !== undefined && Date.now() >= startByMs) throw new StartDeadlineExceeded();
      // The binding is typed as void, but a runtime can also reject asynchronously.
      const physicalInstance = !payload.machine || payload.machine === "io" ? "basic" : payload.machine;
      await container.start({
        ...(this.useNamedImage ? { image, instance: physicalInstance } : {}),
        enableInternet: true,
        entrypoint: ["node", "-e", BOOT_SCRIPT],
        env: {
          SUPERVISOR_BOOT_URL: bootUrl,
          ...(this.env.SUPERVISOR_EXPECTED_SHA256 ? { SUPERVISOR_SHA256: this.env.SUPERVISOR_EXPECTED_SHA256 } : {}),
          SUPERVISOR_AUTOSTART: "1",
          SUPERVISOR_PORT: "8080",
          CACHE_DIR: "/tmp/tp-cache",
          NODE_ENV: "production",
        },
        labels: {
          project_id: payload.projectId,
          environment: payload.environment,
          runtime_profile: payload.runtimeProfile,
        },
      });
      await container.setInactivityTimeout(ACTIVE_INACTIVITY_TIMEOUT_MS);
      const generation = ++this.generation;
      // A pending monitor pins the DO in memory. The new policy reconciles
      // container.running on alarm and before reuse so an idle VM can sleep.
      if (!this.useNamedImage) {
        const onExit = () => this.updateAttempts({ kind: "exit", generation });
        void container.monitor().then(onExit, onExit).catch(() => {});
      }
    }

    const deadline = Date.now() + READY_TIMEOUT_MS;
    const port = container.getTcpPort(8080);
    while (Date.now() < deadline) {
      if (!container.running) throw new Error("Container exited before supervisor readiness");
      try {
        const res = await boundedFetch(
          req => port.fetch(req), "http://localhost:8080/healthz", Math.min(2_000, deadline - Date.now())
        );
        if (res.ok) return;
      } catch {
        // A cold container can take several probes before the server is listening.
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
    }
    throw new Error("Container supervisor failed readiness probe on port 8080 within timeout");
  }

  private async forwardToSupervisor(pathname: string, body: string): Promise<Response> {
    const init = { method: "POST", headers: { "content-type": "application/json" }, body };
    if (this.ctx.container) {
      const port = this.ctx.container.getTcpPort(8080);
      return boundedFetch(req => port.fetch(req), `http://localhost:8080${pathname}`, FORWARD_TIMEOUT_MS, init);
    }
    if (this.env.LOCAL_SUPERVISOR_URL) {
      const url = this.env.LOCAL_SUPERVISOR_URL.replace(/\/+$/, "") + pathname;
      return boundedFetch(req => fetch(req), url, FORWARD_TIMEOUT_MS, init);
    }
    return Response.json({
      accepted: false,
      reason: "CONTAINER_RUNTIME_NOT_CONFIGURED",
      hint: "Enable containers or set LOCAL_SUPERVISOR_URL for local testing.",
    }, { status: 503 });
  }
}

/** Native durable_object scheduling requires an explicit named image and compute instance. */
export class ManagedInstanceDO extends InstanceDO {
  protected override readonly useNamedImage = true;
}
