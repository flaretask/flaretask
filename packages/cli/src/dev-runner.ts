import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  PoolToRunnerMessageSchema,
  WorkflowWaitSchema,
  createPrefixedId,
  type ExecutePayload,
  type PoolToRunnerMessage,
  type RunnerToPoolMessage,
  type StructuredTaskError,
  type TargetArch,
  type WorkflowWait,
} from "@flaretask/protocol";
import { loadProjectConfig } from "./config-loader.js";
import { scanProjectTasks } from "./scanner.js";

export interface DevRunnerOptions {
  projectRoot: string;
  controlPlaneWsUrl: string;
  devToken: string;
  projectId: string;
  /** Strictly non-production environment name (e.g. "dev" or "dev-alice"). */
  environment: string;
  dirs?: string[];
  slots?: number;
}

/**
 * Local `cli dev` temporary `pull`-mode Runner:
 * - Connects outbound via 1 WSS to PoolDO using the exact same protocol as Self-Hosted Agent.
 * - Executes tasks directly from local source with hot reload (zero Docker required).
 * - Supports `task.config.ts` custom `dirs`, `schemaTask`, lifecycle hooks, `AbortTaskRunError`,
 *   global `logger`, and parent-child `triggerAndWait()`.
 * - Never permitted to bind to "production" / "prod" environments.
 */
export class DevPullRunner {
  private readonly opts: DevRunnerOptions;
  private readonly runnerId = createPrefixedId("dev");
  private readonly sessionId = createPrefixedId("sess");
  private readonly activeChildren = new Map<
    string,
    { child: ChildProcess; payload: ExecutePayload; cancelled: boolean }
  >();
  private resolvedDirs: string[] = ["./workers"];
  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: DevRunnerOptions) {
    if (/^(prod|production)$/i.test(opts.environment)) {
      throw new Error(
        `Refusing to start cli dev runner against production environment "${opts.environment}". Use a personal/dev environment.`
      );
    }
    this.opts = opts;
  }

  async start(): Promise<void> {
    const { config } = await loadProjectConfig(this.opts.projectRoot);
    this.resolvedDirs =
      this.opts.dirs && this.opts.dirs.length > 0 ? this.opts.dirs : config.dirs;

    const scan = scanProjectTasks({
      projectRoot: this.opts.projectRoot,
      dirs: this.resolvedDirs,
    });
    if (scan.diagnostics.length > 0) {
      for (const diag of scan.diagnostics) {
        console.warn(
          `[flaretask dev] WARNING ${diag.file} imports "${diag.specifier}": ${diag.reason}`
        );
      }
    }
    console.log(
      `[flaretask dev] Discovered ${scan.allTaskIds.length} task(s): ${scan.allTaskIds.join(", ") || "(none)"}`
    );
    console.log(
      `[flaretask dev] taskContentHash=${scan.taskContentHash.slice(0, 12)} (env=${this.opts.environment})`
    );

    const arch: TargetArch = os.arch() === "arm64" ? "linux/arm64" : "linux/amd64";
    const totalSlots = this.opts.slots ?? 4;

    const url = new URL(this.opts.controlPlaneWsUrl);
    url.searchParams.set("token", this.opts.devToken);
    url.searchParams.set("runnerId", this.runnerId);

    const ws = new WebSocket(url.toString());
    this.ws = ws;

    ws.addEventListener("open", () => {
      console.log(`[flaretask dev] Connected to PoolDO as ${this.runnerId} (pull mode)`);
      this.send({
        type: "register",
        runnerId: this.runnerId,
        runnerKind: "dev",
        sessionId: this.sessionId,
        protocolVersion: 2,
        arch,
        totalSlots,
        capabilities: ["local-dev"],
        devScope: {
          projectId: this.opts.projectId,
          environment: this.opts.environment,
        },
      });
      this.sendCapacity(totalSlots);
    });

    ws.addEventListener("message", (event) => {
      const parsed = PoolToRunnerMessageSchema.safeParse(JSON.parse(String(event.data)));
      if (!parsed.success) {
        console.error("[flaretask dev] Invalid message from PoolDO:", parsed.error.message);
        return;
      }
      void this.handleMessage(parsed.data, totalSlots);
    });

    ws.addEventListener("close", (ev) => {
      console.log(`[flaretask dev] Disconnected (${ev.code} ${ev.reason})`);
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    });
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const [, entry] of this.activeChildren) {
      entry.child.kill("SIGKILL");
    }
    this.activeChildren.clear();
    this.ws?.close(1000, "dev_shutdown");
  }

  private async handleMessage(msg: PoolToRunnerMessage, totalSlots: number): Promise<void> {
    switch (msg.type) {
      case "registered": {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (this.activeChildren.size === 0) return;
          this.send({
            type: "heartbeatBatch",
            runnerId: this.runnerId,
            sessionId: this.sessionId,
            leases: [...this.activeChildren.values()].map(({ payload }) => ({
              runId: payload.runId,
              attemptId: payload.attemptId,
              leaseId: payload.leaseId,
            })),
          });
        }, msg.heartbeatIntervalSec * 1000);
        break;
      }
      case "execute": {
        await this.executeLocally(msg.payload, totalSlots);
        break;
      }
      case "cancel": {
        const active = this.activeChildren.get(msg.attemptId);
        if (active && active.payload.runId === msg.runId && active.payload.leaseId === msg.leaseId) {
          active.cancelled = true;
          active.child.kill("SIGTERM");
          setTimeout(() => {
            if (active.child.exitCode === null && active.child.signalCode === null) active.child.kill("SIGKILL");
          }, 5_000).unref();
        }
        break;
      }
      case "kick": {
        console.warn(`[flaretask dev] Session revoked by control plane: ${msg.reason}`);
        this.stop();
        break;
      }
      case "completeAck":
      case "heartbeatResult":
        break;
    }
  }

  private async executeLocally(payload: ExecutePayload, totalSlots: number): Promise<void> {
    if (this.activeChildren.has(payload.attemptId)) return;
    this.send({
      type: "ack",
      runId: payload.runId,
      attemptId: payload.attemptId,
      leaseId: payload.leaseId,
      slotId: payload.slotId,
    });

    const controlPlaneHttpUrl = new URL(this.opts.controlPlaneWsUrl).origin.replace(/^ws/, "http");
    const inlineRunner = `
      const { AsyncLocalStorage } = require("node:async_hooks");
      const crypto = require("node:crypto");
      const { pathToFileURL } = require("node:url");
      const fs = require("node:fs");
      const path = require("node:path");

      function walkFiles(dir) {
        const out = [];
        if (!fs.existsSync(dir)) return out;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === "__tests__" || entry.name === "node_modules") continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) out.push(...walkFiles(full));
          else if (/\\.(ts|tsx|mts|js|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts") && !/\\.(test|spec)\\./i.test(entry.name)) {
            out.push(full);
          }
        }
        return out;
      }

      async function finish(result) {
        await new Promise((resolve, reject) => {
          process.send({ type: "attempt-result", result }, err => err ? reject(err) : resolve());
        });
        process.exitCode = result.ok ? 0 : 1;
        if (process.connected) process.disconnect();
        setTimeout(() => process.exit(process.exitCode), 250).unref();
      }

      (async () => {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const cpHttp = process.env.TASK_DEV_CP_HTTP;
        const dirs = JSON.parse(process.env.TASK_DEV_DIRS || '["./workers"]');

        const ac = new AbortController();
        process.on("SIGTERM", () => ac.abort(new Error("cancelled")));

        const RUNTIME_STORE_SYMBOL = Symbol.for("@task-platform/sdk/runtime-store");
        const als = new AsyncLocalStorage();
        globalThis[RUNTIME_STORE_SYMBOL] = als;

        const taskLogger = {
          debug: (m, meta) => console.log("[debug]", m, meta ?? ""),
          info: (m, meta) => console.log("[info]", m, meta ?? ""),
          warn: (m, meta) => console.warn("[warn]", m, meta ?? ""),
          error: (m, meta) => console.error("[error]", m, meta ?? ""),
        };

        const runtimeCtx = {
          runId: payload.runId,
          attemptId: payload.attemptId,
          attemptNumber: payload.attemptNumber,
          maxAttempts: payload.maxAttempts ?? 3,
          releaseId: payload.releaseId,
          idempotencyKey: payload.idempotencyKey,
          attemptToken: payload.attemptToken,
          workflowResumes: payload.workflowResumes,
          controlPlaneUrl: cpHttp ?? "",
          signal: ac.signal,
          logger: taskLogger,
        };

        let matched = null;
        for (const relDir of dirs) {
          const files = walkFiles(path.resolve(process.cwd(), relDir));
          for (const f of files) {
            const mod = await import(pathToFileURL(f).href);
            for (const val of Object.values(mod)) {
              if (val && val.__kind === "task_platform_task" && val.id === payload.taskId) {
                matched = val;
                break;
              }
            }
            if (matched) break;
          }
          if (matched) break;
        }
        if (!matched) throw new Error("Task not found locally: " + payload.taskId);

        async function hydrate(ref, label) {
          if (ref.kind === "inline") return ref.json;
          if (!ref.presignedGetUrl) throw new Error("Missing signed download URL for R2 " + label);
          const r2Res = await fetch(ref.presignedGetUrl, { signal: ac.signal });
          if (!r2Res.ok) throw new Error("Failed hydrating R2 " + label + " (" + r2Res.status + ")");
          const buf = Buffer.from(await r2Res.arrayBuffer());
          if (crypto.createHash("sha256").update(buf).digest("hex") !== ref.sha256) {
            throw new Error("R2 " + label + " SHA-256 mismatch");
          }
          return JSON.parse(buf.toString("utf8"));
        }
        const rawInput = await hydrate(payload.input, "input");

        let validatedInput = rawInput;
        if (matched.schema && typeof matched.schema.safeParse === "function") {
          const parsed = matched.schema.safeParse(rawInput);
          if (!parsed.success) {
            const schemaErr = new Error("Schema validation failed: " + parsed.error.message);
            schemaErr.__schemaFailed = true;
            throw schemaErr;
          }
          validatedInput = parsed.data;
        }

        const ctx = {
          runId: payload.runId,
          attemptId: payload.attemptId,
          attemptNumber: payload.attemptNumber,
          maxAttempts: payload.maxAttempts ?? 3,
          releaseId: payload.releaseId,
          idempotencyKey: payload.idempotencyKey,
          signal: ac.signal,
          logger: taskLogger,
          step: {
            run: async (stepKey, fn) => {
              const steps = payload.completedSteps ?? {};
              if (Object.hasOwn(steps, stepKey)) return hydrate(steps[stepKey], "step");
              const value = await fn();
              if (cpHttp) {
                const serialized = JSON.stringify(value ?? null);
                const commit = await fetch(cpHttp + "/v1/attempts/step", {
                  method: "POST",
                  signal: ac.signal,
                  headers: {
                    "content-type": "application/json",
                    authorization: "Bearer " + payload.attemptToken,
                  },
                  body: JSON.stringify({
                    stepKey,
                    output: {
                      kind: "inline",
                      json: value ?? null,
                      sizeBytes: Buffer.byteLength(serialized, "utf8"),
                    },
                  }),
                });
                if (!commit.ok || !(await commit.json()).accepted) {
                  throw new Error("Step commit rejected (" + commit.status + ")");
                }
              }
              return value;
            },
          },
          artifacts: {
            upload: async (name, data, options) => {
              const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
              if (cpHttp) {
                const upRes = await fetch(cpHttp + "/v1/artifacts/upload?name=" + encodeURIComponent(name), {
                  method: "POST",
                  headers: {
                    "content-type": options?.contentType ?? "application/octet-stream",
                    authorization: "Bearer " + payload.attemptToken,
                  },
                  body: buf,
                });
                if (upRes.ok) return await upRes.json();
              }
              return { id: "dev_" + name, r2Key: "dev/" + name, sha256: crypto.createHash("sha256").update(buf).digest("hex"), sizeBytes: buf.byteLength, contentType: options?.contentType ?? "application/octet-stream" };
            },
          },
        };

        try {
          const outcome = await als.run(runtimeCtx, async () => {
            if (typeof matched.onStartAttempt === "function") {
              await matched.onStartAttempt({ payload: validatedInput, ctx });
            }
            const res = await matched.run(validatedInput, ctx);
            const suspend = res?.[Symbol.for("@flaretask/workflow/suspend")];
            if (suspend !== undefined) {
              if (matched.workflow !== true || payload.workflowResumes === undefined) {
                throw new Error("Only workflow runs may suspend");
              }
              return { ok: true, suspend };
            }
            if (typeof matched.onSuccess === "function") {
              await matched.onSuccess({ payload: validatedInput, output: res, ctx });
            }
            return { ok: true, output: res };
          });
          await finish(outcome);
        } catch (err) {
          const isAbort = Boolean(err && typeof err === "object" && (err.__abortTaskRun === true || err.name === "AbortTaskRunError"));
          let retryable = !ac.signal.aborted && !isAbort;
          if (!isAbort && !ac.signal.aborted && typeof matched.catchError === "function") {
            try {
              const catchRes = await als.run(runtimeCtx, () => matched.catchError({ payload: validatedInput, error: err, ctx }));
              if (catchRes && catchRes.skipRetrying === true) retryable = false;
            } catch {}
          }
          if ((!retryable || payload.attemptNumber >= (payload.maxAttempts ?? 3)) && typeof matched.onFailure === "function") {
            try {
              await als.run(runtimeCtx, () => matched.onFailure({ payload: validatedInput, error: err, ctx }));
            } catch {}
          }
          const e = err instanceof Error ? err : new Error(String(err));
          await finish({
            ok: false,
            error: {
              code: isAbort ? (err.code || "ABORT_TASK_RUN") : "TASK_ERROR",
              message: e.message,
              stack: e.stack,
              retryable,
            },
          });
        }
      })().catch(async (err) => {
        const schemaFailed = Boolean(err && err.__schemaFailed);
        await finish({
          ok: false,
          error: {
            code: schemaFailed ? "SCHEMA_VALIDATION_ERROR" : "TASK_ERROR",
            message: err.message,
            stack: err.stack,
            retryable: !schemaFailed,
          },
        });
      });
    `;

    const child = spawn(process.execPath, ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href, "-e", inlineRunner], {
      cwd: this.opts.projectRoot,
      env: {
        ...process.env,
        TASK_DEV_CP_HTTP: controlPlaneHttpUrl,
        TASK_DEV_DIRS: JSON.stringify(this.resolvedDirs),
      },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });

    const active = { child, payload, cancelled: false };
    this.activeChildren.set(payload.attemptId, active);
    this.sendCapacity(totalSlots);

    // Resume history can exceed the OS environment limit. Keep it out of logs and
    // use a separate IPC channel for the actual outcome, just like the supervisor.
    type Outcome = { ok: boolean; output?: unknown; suspend?: WorkflowWait; error?: StructuredTaskError };
    let outcome: Outcome | undefined;
    let spawnError: Error | undefined;
    child.on("message", (message: { type?: string; result?: Outcome }) => {
      if (message?.type === "attempt-result") outcome = message.result;
    });
    child.once("error", (err) => { spawnError = err; });
    child.stdin?.on("error", (err) => { spawnError ??= err; });
    child.stdin?.end(JSON.stringify(payload));
    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      process.stdout.write(`[${payload.taskId}:${payload.runId.slice(-6)}] ${text}`);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[${payload.taskId}:${payload.runId.slice(-6)}] ${chunk.toString("utf8")}`);
    });

    const timeout = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, payload.timeoutSec * 1000);
    timeout.unref();
    child.on("close", (exitCode) => {
      clearTimeout(timeout);
      if (!this.activeChildren.delete(payload.attemptId)) return;
      const { runId, attemptId, leaseId, slotId } = payload;
      const ids = { runId, attemptId, leaseId, slotId };
      const complete = { type: "complete", ...ids } as const;
      if (active.cancelled) {
        this.send({ type: "cancelAck", ...ids, terminated: true });
      } else if (outcome?.ok && exitCode === 0) {
        if (outcome.suspend !== undefined) {
          const wait = WorkflowWaitSchema.safeParse(outcome.suspend);
          if (wait.success && payload.workflowResumes !== undefined) {
            this.send({ ...complete, ok: true, suspend: wait.data });
          } else {
            this.send({
              ...complete, ok: false,
              error: { code: "INVALID_WORKFLOW_WAIT", message: "Invalid workflow suspension", retryable: false },
            });
          }
        } else {
          const json = outcome.output ?? null;
          this.send({
            ...complete,
            ok: true,
            output: { kind: "inline", json, sizeBytes: Buffer.byteLength(JSON.stringify(json), "utf8") },
          });
        }
      } else if (outcome?.error && exitCode === 1) {
        this.send({ ...complete, ok: false, error: { ...outcome.error, exitCode } });
      } else {
        this.send({
          ...complete,
          ok: false,
          error: {
            code: exitCode === 137 ? "OOM_OR_SIGKILL" : "PROCESS_CRASH",
            message: spawnError?.message ?? `Dev child process exited unexpectedly with code ${exitCode}`,
            retryable: true,
            exitCode: exitCode ?? 1,
          },
        });
      }
      this.sendCapacity(totalSlots);
    });
  }

  private sendCapacity(totalSlots: number): void {
    this.send({
      type: "reportCapacity",
      runnerId: this.runnerId,
      sessionId: this.sessionId,
      freeSlots: Math.max(0, totalSlots - this.activeChildren.size),
      activeAttempts: [...this.activeChildren.values()].map(({ payload }) => ({
        runId: payload.runId,
        attemptId: payload.attemptId,
        leaseId: payload.leaseId,
        slotId: payload.slotId,
      })),
    });
  }

  private send(msg: RunnerToPoolMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}

export function resolveWorkersDir(cwd: string): string {
  return path.resolve(cwd, "workers");
}
