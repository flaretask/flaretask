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
  pruneBundleCache,
  serializeOutputRef,
  spawnIsolatedAttempt,
} from "@flaretask/runtime-supervisor";
import {
  discoverOrphanContainers,
  killLabeledContainer,
  spawnDockerIsolatedAttempt,
} from "./docker-runner.js";

function encodeTokenSubprotocol(token: string): string {
  const b64 = Buffer.from(token, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `flaretask-auth.${b64}`;
}

export interface AgentConfig {
  poolWsUrl: string;
  /** HTTP control plane base URL for log streaming, child triggers & attempt-scoped R2 artifact uploads. */
  controlPlaneHttpUrl?: string;
  runnerId: string;
  runnerToken: string;
  totalSlots: number;
  capabilities: string[];
  cacheDir?: string;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
  /** `docker` executes attempts inside a hardened `--read-only --cap-drop=ALL` container when `dockerImageRef` is set, and reconciles orphan containers. */
  executionMode?: "process" | "docker";
  /** Immutable `@sha256:`-pinned runtime image ref for `executionMode: "docker"`. */
  dockerImageRef?: string;
  /** Optional custom `docker` CLI binary path (useful for Podman or isolated tests). */
  dockerCommand?: string;
  /** Automatically reconnect on transient WebSocket disconnects without killing running child tasks. */
  autoReconnect?: boolean;
  reconnectInitialDelayMs?: number;
  reconnectMaxDelayMs?: number;
  logFlushIntervalMs?: number;
}

/**
 * Self-Hosted Runner Agent (v0.2):
 * - Outbound-only 1-WSS connection to PoolDO (no inbound ports required).
 * - Reports host CPU arch (`linux/amd64` or `linux/arm64`) so SchedulerDO signs matching `depsBundle`.
 * - Downloads & SHA-256-verifies R2 bundles via short-lived signed URLs (never sees CF Registry keys).
 * - Injects pool-scoped decrypted runtime secrets & mounts external `depsBundle/node_modules`.
 * - Executes each attempt in an isolated child process.
 * - Reconciles orphan Docker containers on startup/reconnect and sends batched heartbeats.
 * - Survives transient WSS disconnects when `autoReconnect: true`, keeping in-flight tasks alive.
 */
export class SelfHostedAgent {
  private sessionId = createPrefixedId("sess");
  private readonly activeAttempts = new Map<string, ActiveAttemptReport>();
  private readonly attempts = new Map<string, AttemptControl>();
  private readonly activeBundleRefCounts = new Map<string, number>();
  private readonly pendingFrames: RunnerToPoolMessage[] = [];
  private readonly cacheDir: string;
  private readonly controlPlaneHttpUrl: string;
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private stopped = false;
  private revoked = false;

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
    this.stopped = false;
    this.revoked = false;
    if (this.config.executionMode === "docker") {
      const orphans = await discoverOrphanContainers(this.config.dockerCommand);
      for (const orphan of orphans) {
        this.activeAttempts.set(orphan.attemptId, orphan);
      }
    }

    await this.openSocket(true);
  }

  private async openSocket(initialConnect: boolean): Promise<void> {
    const arch: TargetArch = os.arch() === "arm64" ? "linux/arm64" : "linux/amd64";
    const url = new URL(this.config.poolWsUrl);
    url.searchParams.set("runnerId", this.config.runnerId);
    // Transmit runnerToken via RFC 6455 Sec-WebSocket-Protocol header instead of URL query string
    // so credentials never leak into proxy / access logs!
    url.searchParams.delete("token");
    if (!initialConnect) {
      this.sessionId = createPrefixedId("sess");
    }

    const protocols = this.config.runnerToken
      ? ["flaretask.v2", encodeTokenSubprotocol(this.config.runnerToken)]
      : ["flaretask.v2"];
    const ws = new WebSocket(url.toString(), protocols);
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
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      const code = (event as { code?: number } | undefined)?.code;
      if (code === 4001 || code === 4003) {
        this.revoked = true;
      }
      if (this.stopped || this.revoked || !this.config.autoReconnect) {
        void this.stop();
        return;
      }
      this.handleTransientDisconnect();
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener(
        "open",
        () => {
          if (this.ws !== ws) {
            reject(new Error("SelfHostedAgent stopped before registration"));
            return;
          }
          this.reconnectAttempts = 0;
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

  private handleTransientDisconnect(): void {
    this.ws = null;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    // Abort only pre-spawn bundle downloads; keep active running child tasks alive during reconnect!
    for (const [attemptId, control] of this.attempts.entries()) {
      if (!control.child) {
        void control.cancel("ws_closed_before_spawn");
        this.attempts.delete(attemptId);
        this.activeAttempts.delete(attemptId);
      }
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revoked || !this.config.autoReconnect || this.reconnectTimer) return;
    const initial = Math.max(100, this.config.reconnectInitialDelayMs ?? 500);
    const maxDelay = Math.max(initial, this.config.reconnectMaxDelayMs ?? 15_000);
    const exp = Math.min(maxDelay, initial * 2 ** Math.min(this.reconnectAttempts, 8));
    const jitter = Math.floor(Math.random() * Math.min(500, Math.max(1, exp * 0.2)));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || this.revoked) return;
      void this.openSocket(false).catch(() => {
        if (!this.stopped && !this.revoked) this.scheduleReconnect();
      });
    }, Math.min(maxDelay, exp + jitter));
    this.reconnectTimer.unref?.();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  get isRevoked(): boolean {
    return this.revoked;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const ws = this.ws;
    this.ws = null;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.pendingFrames.length = 0;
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
          await killLabeledContainer(orphan.attemptId, this.config.dockerCommand);
          this.activeAttempts.delete(orphan.attemptId);
        }
        if (!this.ws) return;
        while (this.pendingFrames.length > 0 && this.ws?.readyState === WebSocket.OPEN) {
          const frame = this.pendingFrames.shift()!;
          this.send(frame);
        }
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
          await killLabeledContainer(msg.attemptId, this.config.dockerCommand);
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
        this.revoked = true;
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
    let totalCapturedLogs = 0;
    let logFlushTimer: ReturnType<typeof setInterval> | null = null;
    let logFlushChain: Promise<void> = Promise.resolve();
    const flushLogs = (finalFlush = false): Promise<void> => {
      if (bufferedLogs.length === 0) return logFlushChain;
      while (bufferedLogs.length > 0) {
        const batch = bufferedLogs.splice(0, 500);
        const reqSignal = finalFlush
          ? AbortSignal.timeout(5_000)
          : AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
        logFlushChain = logFlushChain.then(async () => {
          await fetch(`${this.controlPlaneHttpUrl}/v1/logs/ingest`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${payload.attemptToken}`,
            },
            body: JSON.stringify({
              runId: payload.runId,
              attemptId: payload.attemptId,
              entries: batch,
            }),
            signal: reqSignal,
          }).catch(() => {});
        });
        if (!finalFlush) break;
      }
      return logFlushChain;
    };

    const retainedDirs: string[] = [];
    try {
      if (!payload.bundles) {
        throw new Error("Self-hosted execution requires signed R2 codeBundle");
      }

      const entry = await prepareAttemptBundles(payload.bundles, this.cacheDir, signal);
      retainedDirs.push(path.resolve(entry.cwd));
      if (entry.extraNodePath) retainedDirs.push(path.resolve(path.dirname(entry.extraNodePath)));
      for (const dir of retainedDirs) {
        this.activeBundleRefCounts.set(dir, (this.activeBundleRefCounts.get(dir) ?? 0) + 1);
      }
      pruneBundleCache(this.cacheDir, new Set(this.activeBundleRefCounts.keys()), {
        maxEntries: this.config.maxCacheEntries,
        maxBytes: this.config.maxCacheBytes,
      });

      signal.throwIfAborted();
      logFlushTimer = setInterval(() => {
        if (bufferedLogs.length > 0 && !signal.aborted) void flushLogs(false);
      }, this.config.logFlushIntervalMs ?? 2_500);
      logFlushTimer.unref?.();

      const onLog = (stream: "stdout" | "stderr", message: string) => {
        if (totalCapturedLogs >= 5_000) return;
        totalCapturedLogs++;
        bufferedLogs.push({
          ts: Date.now(),
          stream,
          level: stream === "stderr" ? "error" : "info",
          message,
        });
        if (bufferedLogs.length >= 250 && !signal.aborted) {
          void flushLogs(false);
        }
      };

      control.child =
        this.config.executionMode === "docker" && this.config.dockerImageRef
          ? spawnDockerIsolatedAttempt({
              runtimeImageRef: this.config.dockerImageRef,
              bundleCacheHostDir: this.cacheDir,
              hostEntryModulePath: entry.entryModulePath,
              hostCwd: entry.cwd,
              hostExtraNodePath: entry.extraNodePath,
              payload,
              secrets: payload.secrets,
              callbackBaseUrl: this.controlPlaneHttpUrl,
              dockerCommand: this.config.dockerCommand,
              onLog,
            })
          : spawnIsolatedAttempt({
              payload,
              ...entry,
              secrets: payload.secrets,
              callbackBaseUrl: this.controlPlaneHttpUrl,
              onLog,
            });
      const res = await control.child.promise;
      if (logFlushTimer) {
        clearInterval(logFlushTimer);
        logFlushTimer = null;
      }
      await flushLogs(true);
      if (signal.aborted) return;

      // Automatic child timeouts are completed failures. Only an external cancellation
      // suppresses completion, as the pool expects a cancelAck in that case.
      if (signal.aborted) return;
      const output = res.ok && !res.suspend
        ? await serializeOutputRef(res.output, this.controlPlaneHttpUrl, payload.attemptToken, signal)
        : undefined;
      if (signal.aborted) return;
      this.sendReliable({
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
      if (logFlushTimer) {
        clearInterval(logFlushTimer);
        logFlushTimer = null;
      }
      await flushLogs(true);
      if (signal.aborted) return;
      this.sendReliable({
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
      if (logFlushTimer) clearInterval(logFlushTimer);
      for (const dir of retainedDirs) {
        const next = (this.activeBundleRefCounts.get(dir) ?? 1) - 1;
        if (next <= 0) this.activeBundleRefCounts.delete(dir);
        else this.activeBundleRefCounts.set(dir, next);
      }
      if (retainedDirs.length > 0) {
        pruneBundleCache(this.cacheDir, new Set(this.activeBundleRefCounts.keys()), {
          maxEntries: this.config.maxCacheEntries,
          maxBytes: this.config.maxCacheBytes,
        });
      }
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

  private sendReliable(msg: RunnerToPoolMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else if (this.config.autoReconnect && !this.stopped && !this.revoked && this.pendingFrames.length < 1000) {
      this.pendingFrames.push(msg);
    }
  }

  private send(msg: RunnerToPoolMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
