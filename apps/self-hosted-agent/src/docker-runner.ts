import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  WorkflowWaitSchema,
  type ActiveAttemptReport,
  type ExecutePayload,
  type StructuredTaskError,
  type WorkflowWait,
} from "@flaretask/protocol";
import {
  ATTEMPT_BOOTSTRAP_CLI_FLAG,
  DOCKER_RESULT_PREFIX,
  resolveAttemptBootstrapScript,
  type AttemptBootstrapEnvelope,
  type ChildExecutionResult,
  type RunningAttemptHandle,
} from "@flaretask/runtime-supervisor";

const execFileAsync = promisify(execFile);

function resolveDockerCommand(dockerCmd: string, args: string[]): [string, string[]] {
  if (/\.(?:mjs|cjs|js)$/i.test(dockerCmd)) {
    return [process.execPath, [dockerCmd, ...args]];
  }
  return [dockerCmd, args];
}

export interface DockerRunSpec {
  /** Platform base image pinned strictly by immutable sha256 digest (NEVER :latest). */
  runtimeImageRef: string;
  payload: ExecutePayload;
  bundleCacheHostDir: string;
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  network?: string;
  interactiveStdin?: boolean;
  workdir?: string;
  env?: Record<string, string>;
  entrypointArgs?: string[];
}

/**
 * Builds hardened `docker run` arguments for self-hosted execution:
 * - Immutable sha256-pinned base image (prevents supply-chain tag drift)
 * - `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`
 * - Strict `--memory`, `--cpus`, `--pids-limit`
 * - NEVER mounts host `/var/run/docker.sock`
 * - Deterministic `platform.*` labels for startup orphan container reconciliation
 */
export function buildHardenedDockerArgs(spec: DockerRunSpec): string[] {
  if (!/@sha256:[a-f0-9]{64}$/.test(spec.runtimeImageRef)) {
    throw new Error(
      `Refusing to run unpinned Docker image "${spec.runtimeImageRef}". Must be pinned by @sha256 digest.`
    );
  }

  const args: string[] = [
    "run",
    "--rm",
    ...(spec.interactiveStdin ? ["-i"] : []),
    "--name",
    `tp-${spec.payload.attemptId}`,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=512m",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--memory",
    `${spec.memoryMb ?? 1024}m`,
    "--cpus",
    String(spec.cpus ?? 1),
    "--pids-limit",
    String(spec.pidsLimit ?? 256),
    "--network",
    spec.network ?? "bridge",
    "--label",
    "platform.managed=true",
    "--label",
    `platform.run_id=${spec.payload.runId}`,
    "--label",
    `platform.attempt_id=${spec.payload.attemptId}`,
    "--label",
    `platform.lease_id=${spec.payload.leaseId}`,
    "--label",
    `platform.slot_id=${spec.payload.slotId}`,
    "-v",
    `${spec.bundleCacheHostDir}:/cache:ro`,
  ];

  if (spec.workdir) {
    args.push("-w", spec.workdir);
  }
  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      args.push("-e", `${k}=${v}`);
    }
  }

  args.push(spec.runtimeImageRef);
  if (spec.entrypointArgs && spec.entrypointArgs.length > 0) {
    args.push(...spec.entrypointArgs);
  }
  return args;
}

export interface DockerIsolatedAttemptOptions {
  runtimeImageRef: string;
  bundleCacheHostDir: string;
  hostEntryModulePath: string;
  hostCwd: string;
  hostExtraNodePath?: string;
  payload: ExecutePayload;
  secrets?: Record<string, string>;
  callbackBaseUrl?: string;
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  network?: string;
  dockerCommand?: string;
  onLog?: (stream: "stdout" | "stderr", line: string) => void;
}

function toContainerCachePath(bundleCacheHostDir: string, hostPath: string): string {
  const rel = path.relative(path.resolve(bundleCacheHostDir), path.resolve(hostPath));
  const posix = rel.split(path.sep).join("/");
  return `/cache/${posix}`;
}

function ensureContainerBootstrapStaged(bundleCacheHostDir: string): string {
  const absCache = path.resolve(bundleCacheHostDir);
  fs.mkdirSync(absCache, { recursive: true });
  const stagedHostPath = path.join(absCache, "_flaretask_attempt_bootstrap.mjs");
  let sourcePath: string;
  try {
    sourcePath = fileURLToPath(import.meta.resolve("@flaretask/runtime-supervisor/attempt-bootstrap"));
  } catch {
    sourcePath = resolveAttemptBootstrapScript();
  }
  const srcBytes = fs.readFileSync(sourcePath);
  const existing = fs.statSync(stagedHostPath, { throwIfNoEntry: false });
  if (!existing || existing.size !== srcBytes.byteLength) {
    const tmp = `${stagedHostPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, srcBytes);
    try {
      fs.renameSync(tmp, stagedHostPath);
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }
  return "/cache/_flaretask_attempt_bootstrap.mjs";
}

/**
 * Executes a task attempt inside a hardened `--read-only --cap-drop=ALL` Docker container,
 * mounting the verified host bundle cache at `/cache:ro`, running the shared compiled TypeScript
 * `attempt-bootstrap` module, and passing attempt secrets via stdin (never CLI args or env vars!).
 */
export function spawnDockerIsolatedAttempt(opts: DockerIsolatedAttemptOptions): RunningAttemptHandle {
  const dockerCmd = opts.dockerCommand ?? "docker";
  const containerCwd = toContainerCachePath(opts.bundleCacheHostDir, opts.hostCwd);
  const containerEntry = toContainerCachePath(opts.bundleCacheHostDir, opts.hostEntryModulePath);
  const containerExtraNodePath = opts.hostExtraNodePath
    ? toContainerCachePath(opts.bundleCacheHostDir, opts.hostExtraNodePath)
    : undefined;
  const containerBootstrapPath = ensureContainerBootstrapStaged(opts.bundleCacheHostDir);

  const dockerArgs = buildHardenedDockerArgs({
    runtimeImageRef: opts.runtimeImageRef,
    payload: opts.payload,
    bundleCacheHostDir: path.resolve(opts.bundleCacheHostDir),
    memoryMb: opts.memoryMb,
    cpus: opts.cpus,
    pidsLimit: opts.pidsLimit,
    network: opts.network,
    interactiveStdin: true,
    workdir: containerCwd,
    env: {
      HOME: "/tmp",
      NODE_ENV: "production",
      ...(containerExtraNodePath ? { NODE_PATH: containerExtraNodePath } : {}),
    },
    entrypointArgs: ["node", containerBootstrapPath, ATTEMPT_BOOTSTRAP_CLI_FLAG],
  });

  const [execBin, execArgs] = resolveDockerCommand(dockerCmd, dockerArgs);
  const child: ChildProcess = spawn(execBin, execArgs, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  let killedByCancel = false;
  let processError: Error | undefined;
  type ParsedResult = { ok: boolean; output?: unknown; suspend?: WorkflowWait; error?: StructuredTaskError };
  let parsedResult: ParsedResult | undefined;
  let stderrTail = "";

  const envelope: AttemptBootstrapEnvelope = {
    payload: opts.payload,
    entryModulePath: containerEntry,
    extraNodePath: containerExtraNodePath ?? null,
    secrets: opts.secrets ?? {},
    callbackBaseUrl: opts.callbackBaseUrl ?? null,
    resultTransport: "stdout",
    logFormat: "structured-json",
  };

  child.once("error", (err) => { processError = err; });
  child.stdin?.on("error", (err) => { processError ??= err; });
  child.stdin?.end(JSON.stringify(envelope));

  for (const stream of ["stdout", "stderr"] as const) {
    const pipe = child[stream];
    if (!pipe) continue;
    let pending = "";
    pipe.setEncoding("utf8");
    pipe.on("data", (chunk: string) => {
      if (stream === "stderr") stderrTail = (stderrTail + chunk).slice(-500);
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (stream === "stdout" && line.startsWith(DOCKER_RESULT_PREFIX)) {
          try {
            parsedResult = JSON.parse(line.slice(DOCKER_RESULT_PREFIX.length)) as ParsedResult;
          } catch {}
          continue;
        }
        if (line) opts.onLog?.(stream, line);
      }
    });
    pipe.on("end", () => {
      if (!pending) return;
      if (stream === "stdout" && pending.startsWith(DOCKER_RESULT_PREFIX)) {
        try {
          parsedResult = JSON.parse(pending.slice(DOCKER_RESULT_PREFIX.length)) as ParsedResult;
        } catch {}
      } else {
        opts.onLog?.(stream, pending);
      }
    });
  }

  async function cancelContainer(): Promise<void> {
    if (!killedByCancel) {
      killedByCancel = true;
      await killLabeledContainer(opts.payload.attemptId, dockerCmd);
      try { child.kill("SIGKILL"); } catch {}
    }
    await promise;
  }

  const timeoutTimer = setTimeout(() => { void cancelContainer(); }, opts.payload.timeoutSec * 1000);
  timeoutTimer.unref();

  const promise = new Promise<ChildExecutionResult>((resolve) => {
    child.on("close", (exitCode) => {
      clearTimeout(timeoutTimer);
      if (parsedResult && !killedByCancel && (parsedResult.ok ? exitCode === 0 : exitCode === 1)) {
        if (parsedResult.suspend !== undefined) {
          const wait = WorkflowWaitSchema.safeParse(parsedResult.suspend);
          if (wait.success) {
            resolve({ ok: true, suspend: wait.data, exitCode, killedByCancel: false });
            return;
          }
        }
        resolve({ ...parsedResult, exitCode, killedByCancel: false });
        return;
      }
      resolve({
        ok: false,
        exitCode,
        killedByCancel,
        error: {
          code: killedByCancel ? "CANCELLED_OR_TIMEOUT" : exitCode === 137 ? "OOM_KILLED" : "DOCKER_CONTAINER_ERROR",
          message: killedByCancel
            ? "Docker container terminated by cancel or timeout"
            : processError?.message || stderrTail.trim() || `Docker container exited with code ${exitCode}`,
          retryable: !killedByCancel,
          exitCode: exitCode ?? 1,
        },
      });
    });
  });

  return {
    attemptId: opts.payload.attemptId,
    leaseId: opts.payload.leaseId,
    promise,
    cancel: () => cancelContainer(),
  };
}

/**
 * Scans running Docker containers labeled `platform.managed=true` on Agent startup
 * so crashed/restarted Agents can report orphaned attempts to PoolDO for adoption or kill.
 */
export async function discoverOrphanContainers(dockerCmd = "docker"): Promise<ActiveAttemptReport[]> {
  try {
    const [execBin, execArgs] = resolveDockerCommand(dockerCmd, [
      "ps",
      "--filter",
      "label=platform.managed=true",
      "--format",
      "{{.Label \"platform.run_id\"}}\t{{.Label \"platform.attempt_id\"}}\t{{.Label \"platform.lease_id\"}}\t{{.Label \"platform.slot_id\"}}",
    ]);
    const { stdout } = await execFileAsync(execBin, execArgs);
    const reports: ActiveAttemptReport[] = [];
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [runId, attemptId, leaseId, slotId] = trimmed.split("\t");
      if (runId && attemptId && leaseId && slotId) {
        reports.push({ runId, attemptId, leaseId, slotId });
      }
    }
    return reports;
  } catch {
    return [];
  }
}

export async function killLabeledContainer(attemptId: string, dockerCmd = "docker"): Promise<void> {
  try {
    const [execBin, execArgs] = resolveDockerCommand(dockerCmd, ["kill", `tp-${attemptId}`]);
    await execFileAsync(execBin, execArgs);
  } catch {
    // Already exited
  }
}
