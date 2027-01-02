import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import {
  INLINE_PAYLOAD_LIMIT_BYTES,
  PoolToRunnerMessageSchema,
  WorkflowWaitSchema,
  createPrefixedId,
  type ExecutePayload,
  type PayloadRef,
  type PoolToRunnerMessage,
  type RunnerToPoolMessage,
  type StructuredTaskError,
  type TargetArch,
  type WorkflowWait,
} from "@flaretask/protocol";
import { loadProjectConfig } from "./config-loader.js";
import { deployProjectRelease } from "./deployer.js";
import { scanProjectTasks } from "./scanner.js";

function resolveDevBootstrapScript(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const bundledCloudSupervisor = path.join(selfDir, "cloud", "supervisor.mjs");
  if (fs.existsSync(bundledCloudSupervisor)) return bundledCloudSupervisor;
  try {
    return fileURLToPath(import.meta.resolve("@flaretask/runtime-supervisor/attempt-bootstrap"));
  } catch {
    const monorepoJs = path.resolve(selfDir, "../../../apps/runtime-supervisor/dist/attempt-bootstrap.js");
    if (fs.existsSync(monorepoJs)) return monorepoJs;
    const monorepoTs = path.resolve(selfDir, "../../../apps/runtime-supervisor/src/attempt-bootstrap.ts");
    if (fs.existsSync(monorepoTs)) return monorepoTs;
    throw new Error("Could not locate FlareTask attempt bootstrap module.");
  }
}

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
    url.searchParams.delete("token");
    url.searchParams.set("runnerId", this.runnerId);

    const tokenB64 = Buffer.from(this.opts.devToken, "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
    const ws = new WebSocket(url.toString(), ["flaretask.v2", `flaretask-auth.${tokenB64}`]);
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
    const bootstrapScriptPath = resolveDevBootstrapScript();
    const tsxHref = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

    const child = spawn(
      process.execPath,
      ["--import", tsxHref, bootstrapScriptPath, "--flaretask-attempt-bootstrap"],
      {
        cwd: this.opts.projectRoot,
        env: {
          ...process.env,
        },
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      }
    );

    const active = { child, payload, cancelled: false };
    this.activeChildren.set(payload.attemptId, active);
    this.sendCapacity(totalSlots);

    // Resume history can exceed the OS environment limit. Keep it out of logs and
    // use a separate IPC channel for the actual outcome, sharing the exact compiled
    // TypeScript `attempt-bootstrap` module used by RuntimeSupervisor & Docker runner.
    type Outcome = { ok: boolean; output?: unknown; suspend?: WorkflowWait; error?: StructuredTaskError };
    let outcome: Outcome | undefined;
    let spawnError: Error | undefined;
    child.on("message", (message: { type?: string; result?: Outcome }) => {
      if (message?.type === "attempt-result") outcome = message.result;
    });
    child.once("error", (err) => { spawnError = err; });
    child.stdin?.on("error", (err) => { spawnError ??= err; });
    child.stdin?.end(
      JSON.stringify({
        payload,
        scanDirs: this.resolvedDirs,
        callbackBaseUrl: controlPlaneHttpUrl,
        resultTransport: "ipc",
        logFormat: "dev-pretty",
      })
    );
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
      void (async () => {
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
            const bytes = Buffer.from(JSON.stringify(json), "utf8");
            let outputRef: PayloadRef = { kind: "inline", json, sizeBytes: bytes.byteLength };
            if (bytes.byteLength > INLINE_PAYLOAD_LIMIT_BYTES && controlPlaneHttpUrl) {
              const upRes = await fetch(`${controlPlaneHttpUrl}/v1/artifacts/upload?name=__output.json`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${payload.attemptToken}` },
                body: bytes,
                signal: AbortSignal.timeout(15_000),
              }).catch(() => null);
              if (upRes?.ok) {
                const up = (await upRes.json()) as { r2Key: string; sha256: string; sizeBytes: number; downloadUrl?: string };
                outputRef = { kind: "r2", r2Key: up.r2Key, sha256: up.sha256, sizeBytes: up.sizeBytes, presignedGetUrl: up.downloadUrl };
              }
            }
            this.send({
              ...complete,
              ok: true,
              output: outputRef,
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
      })();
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

export interface EmbeddedDevServerOptions {
  projectRoot: string;
  port?: number;
  writeEnvPath?: string;
  openBrowser?: boolean;
  watchFiles?: boolean;
  once?: boolean;
  log?: (msg: string) => void;
}

export interface EmbeddedDevServerHandle {
  origin: string;
  apiKey: string;
  projectId: string;
  environment: string;
  releaseId: string;
  close(): Promise<void>;
}

function writeLocalEnvFile(projectRoot: string, relOrAbsPath: string, origin: string, apiKey: string): string {
  const dest = path.resolve(projectRoot, relOrAbsPath);
  const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    throw new Error("Choose a regular env file, not a directory or link.");
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const envBlock = `TASK_PLATFORM_API_URL=${origin}\nTASK_PLATFORM_API_KEY=${apiKey}\n`;
  let next = envBlock;
  if (existing) {
    const lines = fs.readFileSync(dest, "utf8")
      .split(/\r?\n/)
      .filter((line) => !/^\s*(?:export\s+)?TASK_PLATFORM_API_(?:URL|KEY)\s*=/.test(line));
    while (lines.length > 0 && !lines[lines.length - 1]) lines.pop();
    next = (lines.length > 0 ? lines.join("\n") + "\n" : "") + envBlock;
  }
  const tmp = `${dest}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, next, { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, dest);
  return dest;
}

function openBrowserUrl(url: string, log: (msg: string) => void): void {
  const [cmd, ...args] =
    process.platform === "win32"
      ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
      : process.platform === "darwin"
        ? ["open", url]
        : ["xdg-open", url];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => log("Open the Dashboard link above in your browser."));
  child.unref();
}

/**
 * Universal Embedded Local Dev Server (`npx flaretask dev`):
 * Works inside ANY existing Next.js, Hono, Express, or standalone TypeScript project!
 * - Boots an embedded local Control Plane (Miniflare + D1 + R2 + Queues + 5 SQLite DOs) + Node Supervisor
 * - Binds a deterministic loopback port (default 8787, falling back cleanly if busy) & persistent local API key
 * - Scans & deploys tasks directly in-process without needing `trigger.ts` or any Cloudflare account
 * - Hot-reloads updated task code on file save WITHOUT firing accidental task runs on Ctrl+S
 */
export async function startEmbeddedDevServer(
  options: EmbeddedDevServerOptions
): Promise<EmbeddedDevServerHandle> {
  const projectRoot = path.resolve(options.projectRoot);
  const log = options.log ?? console.log;
  const { config } = await loadProjectConfig(projectRoot);
  const projectId = process.env.TASK_PLATFORM_PROJECT_ID ?? config.project ?? "proj_demo";
  const environment = process.env.TASK_PLATFORM_ENV ?? "dev";

  const flaretaskDir = path.join(projectRoot, ".flaretask");
  const storageDir = options.once
    ? fs.mkdtempSync(path.join(os.tmpdir(), "flaretask-dev-once-"))
    : path.join(flaretaskDir, "local");
  const lockFile = path.join(flaretaskDir, "session.lock");
  const sessionInfoFile = path.join(storageDir, "session.json");

  if (!options.once) {
    fs.mkdirSync(flaretaskDir, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(flaretaskDir).isSymbolicLink()) {
      throw new Error("Use a project-owned .flaretask directory.");
    }
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: "wx", mode: 0o600 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      const pid = Number(fs.readFileSync(lockFile, "utf8").trim());
      let alive = false;
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (killErr) {
          if ((killErr as NodeJS.ErrnoException).code !== "ESRCH") alive = true;
        }
      }
      if (alive) {
        throw new Error("A local FlareTask dev session is already running in this project.");
      }
      fs.unlinkSync(lockFile);
      fs.writeFileSync(lockFile, String(process.pid), { flag: "wx", mode: 0o600 });
    }
  }

  let localModuleHref: string;
  try {
    localModuleHref = import.meta.resolve("@flaretask/local/dist/index.mjs");
  } catch {
    localModuleHref = pathToFileURL(path.resolve(projectRoot, "packages/local/dist/index.mjs")).href;
  }

  const { startLocalPlatform } = (await import(localModuleHref)) as {
    startLocalPlatform: (
      root: string,
      opts?: { port?: number; strictPort?: boolean; persistentKey?: boolean; projectId?: string; environment?: string }
    ) => Promise<{ origin: string; key: string; close: () => Promise<void> }>;
  };

  let platform: { origin: string; key: string; close: () => Promise<void> } | undefined;
  const watchers: fs.FSWatcher[] = [];
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  async function cleanup(): Promise<void> {
    if (closed) return;
    closed = true;
    if (reloadTimer) clearTimeout(reloadTimer);
    for (const w of watchers) w.close();
    watchers.length = 0;
    try {
      await platform?.close();
    } finally {
      if (!options.once) {
        try { fs.unlinkSync(sessionInfoFile); } catch {}
        try { fs.unlinkSync(lockFile); } catch {}
      } else {
        fs.rmSync(storageDir, { recursive: true, force: true, maxRetries: 4 });
      }
    }
  }

  try {
    platform = await startLocalPlatform(storageDir, {
      port: options.port ?? 8787,
      strictPort: options.port !== undefined,
      persistentKey: !options.once,
      projectId,
      environment,
    });
    if (!options.once) {
      const tmp = `${sessionInfoFile}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ origin: platform.origin, pid: process.pid, projectId, environment }) + "\n",
        { flag: "wx", mode: 0o600 }
      );
      fs.renameSync(tmp, sessionInfoFile);
    }

    const publishTasks = async () => {
      const latestCfg = (await loadProjectConfig(projectRoot)).config;
      return deployProjectRelease({
        projectRoot,
        projectId,
        environment,
        dirs: latestCfg.dirs,
        apiUrl: platform!.origin,
        apiKey: platform!.key,
        targetPlatform: "host",
        setAsDefault: true,
      });
    };

    const initial = await publishTasks();
    if (options.writeEnvPath) {
      const written = writeLocalEnvFile(projectRoot, options.writeEnvPath, platform.origin, platform.key);
      log(`[flaretask dev] Wrote local TASK_PLATFORM_API_URL and TASK_PLATFORM_API_KEY to ${written}`);
    }

    const dashboardUrl = `${platform.origin}/console#flaretask-local=${encodeURIComponent(platform.key)}`;
    log(`FlareTask local dev server  /  No Cloudflare account or Docker required`);
    log(`  Local API:  ${platform.origin}`);
    log(`  Project:    ${projectId} (${environment})`);
    log(`  Tasks (${initial.taskCount}): ${initial.manifest.tasks.map((t) => t.id).join(", ")}`);
    log(`  Release:    ${initial.releaseId}`);
    log(`  Dashboard:  ${dashboardUrl}`);
    if (!options.writeEnvPath && !options.once) {
      log(`  App setup:  npx flaretask dev --write-env .env.local`);
    }

    if (options.openBrowser && !options.once && process.stdout.isTTY && !process.env.CI) {
      openBrowserUrl(dashboardUrl, log);
    }

    if (!options.once && options.watchFiles !== false) {
      const watchRoots = new Set<string>();
      for (const relDir of config.dirs) {
        const abs = path.resolve(projectRoot, relDir);
        if (fs.existsSync(abs)) watchRoots.add(abs);
      }
      let activePublish = Promise.resolve();
      const triggerReload = () => {
        if (closed) return;
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          activePublish = activePublish
            .then(async () => {
              if (closed) return;
              const next = await publishTasks();
              if (!next.reusedExisting) {
                log(`[flaretask dev] Reloaded ${next.taskCount} task(s) -> ${next.releaseId}`);
              }
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`[flaretask dev] Reload failed: ${msg}`);
            });
        }, 250);
      };

      for (const dirToWatch of watchRoots) {
        watchers.push(fs.watch(dirToWatch, { recursive: true }, triggerReload));
      }
      watchers.push(
        fs.watch(projectRoot, (_, filename) => {
          if (filename && /^task\.config\.(ts|mts|mjs|js|json)$/.test(filename)) {
            triggerReload();
          }
        })
      );
      log(`Watching ${[...watchRoots].map((d) => path.relative(projectRoot, d) || ".").join(", ")} for task changes (saves hot-reload without auto-triggering runs).`);
    }

    return {
      origin: platform.origin,
      apiKey: platform.key,
      projectId,
      environment,
      releaseId: initial.releaseId,
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
