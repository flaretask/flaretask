import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  PoolToRunnerMessageSchema,
  createPrefixedId,
  type ActiveAttemptReport,
  type ExecutePayload,
  type LogEntry,
  type PoolToRunnerMessage,
  type RunnerToPoolMessage,
  type TargetArch,
} from "@flaretask/protocol";
import {
  AttemptControl,
  prepareAttemptBundles,
  serializeOutputRef,
  spawnIsolatedAttempt,
} from "@flaretask/runtime-supervisor";
import { discoverOrphanContainers, killLabeledContainer } from "./docker-runner.js";

export interface AgentConfig {
  poolWsUrl: string;
  /** HTTP control plane base URL for log streaming, child triggers & attempt-scoped R2 artifact uploads. */
  controlPlaneHttpUrl?: string;
  runnerId: string;
  runnerToken: string;
  totalSlots: number;
  capabilities: string[];
  cacheDir?: string;
  /** Attempts use child processes. The docker option also reconciles orphan containers. */
  executionMode?: "process" | "docker";
}

/**
 * Self-Hosted Runner Agent (v0.2):
 * - Outbound-only 1-WSS connection to PoolDO (no inbound ports required).
 * - Reports host CPU arch (`linux/amd64` or `linux/arm64`) so SchedulerDO signs matching `depsBundle`.
 * - Downloads & SHA-256-verifies R2 bundles via short-lived signed URLs (never sees CF Registry keys).
 * - Injects pool-scoped decrypted runtime secrets & mounts external `depsBundle/node_modules`.
 * - Executes each attempt in an isolated child process.
 * - Reconciles orphan Docker containers on startup/reconnect and sends batched heartbeats.
 */
export class SelfHostedAgent {
  private readonly sessionId = createPrefixedId("sess");
  private readonly activeAttempts = new Map<string, ActiveAttemptReport>();
  private readonly attempts = new Map<string, AttemptControl>();
  private readonly cacheDir: string;
  private readonly controlPlaneHttpUrl: string;
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly config: AgentConfig) {
    this.cacheDir =
      config.cacheDir ?? path.join(os.tmpdir(), `tp-agent-cache-${config.runnerId}`);
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this.controlPlaneHttpUrl =
      config.controlPlaneHttpUrl ??
      new URL(config.poolWsUrl).origin.replace(/^ws/, "http");
  }

  async start(): Promise<void> {
    if (this.ws) throw new Error("SelfHostedAgent already started");
    if (this.config.executionMode === "docker") {
      const orphans = await discoverOrphanContainers();
      for (const orphan of orphans) {
        this.activeAttempts.set(orphan.attemptId, orphan);
      }
    }

    const arch: TargetArch = os.arch() === "arm64" ? "linux/arm64" : "linux/amd64";
    const url = new URL(this.config.poolWsUrl);
    url.searchParams.set("runnerId", this.config.runnerId);
    url.searchParams.set("token", this.config.runnerToken);

    const ws = new WebSocket(url.toString());
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      if (this.ws !== ws) return;
      let data: unknown;
      try {
        data = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const parsed = PoolToRunnerMessageSchema.safeParse(data);
      if (parsed.success) void this.handleMessage(parsed.data);
    });
    ws.addEventListener("close", () => {
      if (this.ws === ws) void this.stop();
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener(
        "open",
        () => {
          if (this.ws !== ws) {
            reject(new Error("SelfHostedAgent stopped before registration"));
            return;
          }
          this.send({
            type: "register",
            runnerId: this.config.runnerId,
            runnerKind: "self-hosted",
            sessionId: this.sessionId,
            protocolVersion: 2,
            arch,
            totalSlots: this.config.totalSlots,
            capabilities: this.config.capabilities,
          });
          this.reportCapacity();
          resolve();
        },
        { once: true }
      );
      const failed = () => reject(new Error("SelfHostedAgent WS connect failed"));
      ws.addEventListener("error", failed, { once: true });
      ws.addEventListener("close", failed, { once: true });
    });
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  async stop(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const stopped = [...this.attempts.values()].map(control => control.cancel("agent_shutdown"));
    this.attempts.clear();
    this.activeAttempts.clear();
    try {
      if (ws && ws.readyState !== WebSocket.CLOSED) ws.close(1000, "agent_shutdown");
    } catch {
      // The peer may have already closed the socket.
    }
    await Promise.all(stopped);
  }

  private async handleMessage(msg: PoolToRunnerMessage): Promise<void> {
    switch (msg.type) {
      case "registered": {
        if (msg.sessionId !== this.sessionId) return;
        for (const orphan of msg.killOrphans) {
          const local = this.activeAttempts.get(orphan.attemptId);
          if (this.config.executionMode !== "docker" || !local || local.runId !== orphan.runId ||
              local.leaseId !== orphan.leaseId || this.attempts.has(orphan.attemptId)) continue;
          await killLabeledContainer(orphan.attemptId);
          this.activeAttempts.delete(orphan.attemptId);
        }
        if (!this.ws) return;
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (this.activeAttempts.size === 0) return;
          const leases = [...this.activeAttempts.values()].map(({ runId, attemptId, leaseId }) =>
            ({ runId, attemptId, leaseId })
          );
          for (let i = 0; i < leases.length; i += 500) {
            this.send({
              type: "heartbeatBatch", runnerId: this.config.runnerId, sessionId: this.sessionId,
              leases: leases.slice(i, i + 500),
            });
          }
        }, msg.heartbeatIntervalSec * 1000);
        break;
      }

      case "execute": {
        void this.executeAttempt(msg.payload);
        break;
      }

      case "cancel": {
        const entry = this.activeAttempts.get(msg.attemptId);
        if (!entry || entry.runId !== msg.runId || entry.leaseId !== msg.leaseId) return;
        const control = this.attempts.get(msg.attemptId);
        if (control) {
          await control.cancel(msg.reason);
        } else if (this.config.executionMode === "docker") {
          await killLabeledContainer(msg.attemptId);
          this.activeAttempts.delete(msg.attemptId);
        } else {
          return;
        }
        this.send({
          type: "cancelAck",
          runId: msg.runId,
          attemptId: msg.attemptId,
          leaseId: msg.leaseId,
          slotId: entry.slotId,
          terminated: true,
        });
        this.reportCapacity();
        break;
      }

      case "kick": {
        await this.stop();
        break;
      }

      case "heartbeatResult": {
        for (const item of msg.results) {
          if (item.shouldCancel || !item.valid) {
            const control = this.attempts.get(item.attemptId);
            if (control?.runId === item.runId && control.leaseId === item.leaseId) {
              void control.cancel("lease_invalidated");
            }
          }
        }
        break;
      }

      case "completeAck":
        break;
    }
  }

  private async executeAttempt(payload: ExecutePayload): Promise<void> {
    if (this.activeAttempts.has(payload.attemptId)) return;

    const control = new AttemptControl(payload.runId, payload.leaseId);
    const { signal } = control;
    this.attempts.set(payload.attemptId, control);
    this.activeAttempts.set(payload.attemptId, {
      runId: payload.runId,
      attemptId: payload.attemptId,
      leaseId: payload.leaseId,
      slotId: payload.slotId,
    });
    this.send({
      type: "ack",
      runId: payload.runId,
      attemptId: payload.attemptId,
      leaseId: payload.leaseId,
      slotId: payload.slotId,
    });
    this.reportCapacity();

    const bufferedLogs: LogEntry[] = [];
    try {
      if (!payload.bundles) {
        throw new Error("Self-hosted execution requires signed R2 codeBundle");
      }

      const entry = await prepareAttemptBundles(payload.bundles, this.cacheDir, signal);
      signal.throwIfAborted();
      control.child = spawnIsolatedAttempt({
        payload,
        ...entry,
        secrets: payload.secrets,
        callbackBaseUrl: this.controlPlaneHttpUrl,
        onLog: (stream, message) => {
          if (bufferedLogs.length >= 500) return;
          bufferedLogs.push({
            ts: Date.now(),
            stream,
            level: stream === "stderr" ? "error" : "info",
            message,
          });
        },
      });
      const res = await control.child.promise;
      if (signal.aborted) return;

      if (bufferedLogs.length > 0) {
        await fetch(`${this.controlPlaneHttpUrl}/v1/logs/ingest`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${payload.attemptToken}`,
          },
          body: JSON.stringify({
            runId: payload.runId,
            attemptId: payload.attemptId,
            entries: bufferedLogs,
          }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        }).catch(() => {});
      }

      // Automatic child timeouts are completed failures. Only an external cancellation
      // suppresses completion, as the pool expects a cancelAck in that case.
      if (signal.aborted) return;
      const output = res.ok && !res.suspend
        ? await serializeOutputRef(res.output, this.controlPlaneHttpUrl, payload.attemptToken, signal)
        : undefined;
      if (signal.aborted) return;
      this.send({
        type: "complete",
        runId: payload.runId,
        attemptId: payload.attemptId,
        leaseId: payload.leaseId,
        slotId: payload.slotId,
        ok: res.ok,
        suspend: res.suspend,
        output,
        error: res.ok ? undefined : res.error,
      });
    } catch (err) {
      if (signal.aborted) return;
      this.send({
        type: "complete",
        runId: payload.runId,
        attemptId: payload.attemptId,
        leaseId: payload.leaseId,
        slotId: payload.slotId,
        ok: false,
        error: {
          code: "AGENT_EXECUTION_ERROR",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        },
      });
    } finally {
      if (this.attempts.get(payload.attemptId) === control) {
        this.attempts.delete(payload.attemptId);
        this.activeAttempts.delete(payload.attemptId);
        this.reportCapacity();
      }
    }
  }

  private reportCapacity(): void {
    this.send({
      type: "reportCapacity",
      runnerId: this.config.runnerId,
      sessionId: this.sessionId,
      freeSlots: Math.max(0, this.config.totalSlots - this.activeAttempts.size),
      activeAttempts: [...this.activeAttempts.values()],
    });
  }

  private send(msg: RunnerToPoolMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
