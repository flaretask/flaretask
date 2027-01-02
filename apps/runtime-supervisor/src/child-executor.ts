import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WorkflowWaitSchema,
  type ExecutePayload,
  type StructuredTaskError,
  type WorkflowWait,
} from "@flaretask/protocol";
import {
  ATTEMPT_BOOTSTRAP_CLI_FLAG,
  type AttemptBootstrapEnvelope,
} from "./attempt-bootstrap.js";

export interface ChildExecutionResult {
  ok: boolean;
  /** The invocation yielded. Its run is still live, with no terminal output. */
  suspend?: WorkflowWait;
  /** The workflow requested an atomic continuation run with fresh replay state. */
  continueAsNew?: { input: unknown; delayMs?: number };
  output?: unknown;
  error?: StructuredTaskError;
  exitCode: number | null;
  killedByCancel: boolean;
}

export interface RunIsolatedAttemptOptions {
  payload: ExecutePayload;
  entryModulePath: string;
  cwd: string;
  secrets?: Record<string, string>;
  /** Extra `node_modules` directory (e.g. extracted `depsBundle/node_modules`) for external native packages like `sharp`. */
  extraNodePath?: string;
  /** Control plane base URL for durable step commits, child triggers & attempt-scoped R2 artifact uploads. */
  callbackBaseUrl?: string;
  /** Grace window between SIGTERM (AbortSignal) and hard SIGKILL. */
  cancelGraceMs?: number;
  maxOldSpaceMb?: number;
  onLog?: (stream: "stdout" | "stderr", line: string) => void;
}

export interface RunningAttemptHandle {
  readonly attemptId: string;
  readonly leaseId: string;
  readonly promise: Promise<ChildExecutionResult>;
  cancel(reason?: string): Promise<void>;
}

/**
 * Spawns ONE isolated Node.js child process per attempt:
 * - Prevents cross-task singleton/global state pollution (common in Next.js `@/lib/*` code)
 * - Resolves external native modules (e.g. `sharp`) from `depsBundle/node_modules` for BOTH ESM & CJS
 * - Binds SDK AsyncLocalStorage runtime context so `logger`, `childTask.triggerAndWait()`, `wait.for()`,
 *   and `retry.onThrow()` work seamlessly inside deeply nested helper functions without passing `ctx`
 * - Executes full task lifecycle: Zod `schema` -> `onStartAttempt` -> `run` -> `onSuccess` / `catchError` / `onFailure`
 * - Recognizes `AbortTaskRunError` (immediate non-retryable failure)
 * - Hydrates Claim-Check R2 inputs transparently (with SHA-256 verification)
 * - Guarantees hard termination on cancel/timeout via `SIGTERM -> grace -> SIGKILL`
 * - Injects secrets via stdin JSON instead of container env vars (avoids 16 KB / 640 KB CF env cap)
 */
const MACHINE_HEAP_MB: Record<string, number> = {
  io: 128,
  lite: 192,
  basic: 768,
  "standard-1": 3072,
  "standard-2": 5120,
  "standard-3": 6144,
  "standard-4": 10240,
};

function killChildProcessTree(child: ChildProcess, sig: "SIGTERM" | "SIGKILL"): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    if (sig === "SIGKILL") {
      try {
        const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        tk.unref();
      } catch {
        // Fallback to direct kill below
      }
    }
    try {
      child.kill(sig);
    } catch {}
    return;
  }

  // On POSIX, child is spawned with `detached: true` as its own process-group leader (-pid),
  // terminating grandchildren (ffmpeg, chromium, shell subcommands) so inherited pipes close!
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      child.kill(sig);
    } catch {}
  }
}

export function resolveAttemptBootstrapScript(): string {
  const selfPath = fileURLToPath(import.meta.url);
  const dir = path.dirname(selfPath);
  const siblingJs = path.join(dir, "attempt-bootstrap.js");
  if (fs.existsSync(siblingJs)) return siblingJs;
  const siblingTs = path.join(dir, "attempt-bootstrap.ts");
  if (fs.existsSync(siblingTs)) return siblingTs;
  // Single-file esbuild bundle (`supervisor.mjs` in `@flaretask/local` or `/tmp/runtime-supervisor.mjs` in Cloudflare Containers)
  return selfPath;
}

export function spawnIsolatedAttempt(opts: RunIsolatedAttemptOptions): RunningAttemptHandle {
  const cancelGraceMs = opts.cancelGraceMs ?? 5_000;
  const maxOldSpaceMb = opts.maxOldSpaceMb ?? MACHINE_HEAP_MB[opts.payload.machine ?? ""] ?? 768;
  let killedByCancel = false;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;

  const childEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    NODE_ENV: process.env.NODE_ENV ?? "production",
    HOME: process.env.HOME ?? process.env.USERPROFILE ?? "",
  };
  if (opts.extraNodePath) {
    childEnv.NODE_PATH = process.env.NODE_PATH
      ? `${opts.extraNodePath}${path.delimiter}${process.env.NODE_PATH}`
      : opts.extraNodePath;
  }

  const bootstrapScriptPath = resolveAttemptBootstrapScript();
  const child: ChildProcess = spawn(
    process.execPath,
    [
      `--max-old-space-size=${maxOldSpaceMb}`,
      bootstrapScriptPath,
      ATTEMPT_BOOTSTRAP_CLI_FLAG,
    ],
    {
      cwd: opts.cwd,
      env: childEnv,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    }
  );

  const envelope: AttemptBootstrapEnvelope = {
    payload: opts.payload,
    entryModulePath: opts.entryModulePath,
    secrets: opts.secrets ?? {},
    extraNodePath: opts.extraNodePath ?? null,
    callbackBaseUrl: opts.callbackBaseUrl ?? null,
    resultTransport: "ipc",
    logFormat: "structured-json",
  };

  let processError: Error | undefined;
  child.once("error", (err) => { processError = err; });
  child.stdin?.on("error", (err) => { processError ??= err; });
  child.stdin?.end(JSON.stringify(envelope));

  type AttemptResult = Pick<ChildExecutionResult, "ok" | "output" | "error" | "suspend" | "continueAsNew">;
  let result: AttemptResult | undefined;
  child.on("message", (message: { type?: string; result?: AttemptResult }) => {
    if (message?.type === "attempt-result") result = message.result;
  });

  let stderrTail = "";
  for (const stream of ["stdout", "stderr"] as const) {
    const pipe = child[stream];
    if (!pipe) continue;
    let pending = "";
    pipe.setEncoding("utf8");
    pipe.on("data", (text: string) => {
      if (stream === "stderr") stderrTail = (stderrTail + text).slice(-500);
      if (!opts.onLog) return;
      const lines = (pending + text).split("\n");
      pending = lines.pop()!;
      for (const line of lines) if (line) opts.onLog(stream, line);
      // Bound memory even if a task continuously writes without a newline.
      if (pending.length >= 64 * 1024) {
        opts.onLog(stream, pending);
        pending = "";
      }
    });
    pipe.on("end", () => { if (pending) opts.onLog?.(stream, pending); });
  }

  const timeoutTimer = setTimeout(() => { void forceKill(); }, opts.payload.timeoutSec * 1000);
  let pipeEscapeTimer: ReturnType<typeof setTimeout> | undefined;
  let forceResolveClose: ((code: number | null) => void) | undefined;

  function schedulePipeBreakout(): void {
    if (pipeEscapeTimer) return;
    pipeEscapeTimer = setTimeout(() => {
      // If a surviving grandchild still holds inherited stdout/stderr descriptors open after SIGKILL,
      // destroy stdio handles and unblock the attempt slot instead of deadlocking forever.
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      try { if (child.connected) child.disconnect(); } catch {}
      forceResolveClose?.(child.exitCode ?? 137);
    }, 600);
    pipeEscapeTimer.unref();
  }

  async function forceKill(): Promise<void> {
    if (!killedByCancel && child.exitCode === null && child.signalCode === null) {
      killedByCancel = true;
      killChildProcessTree(child, "SIGTERM");
      hardTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          killChildProcessTree(child, "SIGKILL");
        }
        schedulePipeBreakout();
      }, cancelGraceMs);
      hardTimer.unref();
      if (process.platform === "win32") {
        // On Windows, child.kill("SIGTERM") terminates the direct process immediately without POSIX SIGTERM traps,
        // so also sweep any orphaned grandchildren after cancelGraceMs (or 300ms if parent already exited).
        child.once("exit", () => {
          if (killedByCancel) {
            killChildProcessTree(child, "SIGKILL");
            schedulePipeBreakout();
          }
        });
      }
    }
    // Cancellation is acknowledged only after the child tree has exited and pipes are closed.
    await promise;
  }

  const promise = new Promise<ChildExecutionResult>((resolve) => {
    let settled = false;
    const onFinished = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(hardTimer);
      clearTimeout(pipeEscapeTimer);
      if (result && !killedByCancel && (result.ok ? exitCode === 0 : exitCode === 1)) {
        if (result.suspend !== undefined) {
          const wait = WorkflowWaitSchema.safeParse(result.suspend);
          if (!wait.success || !result.ok || opts.payload.workflowResumes === undefined) {
            resolve({
              ok: false, exitCode, killedByCancel: false,
              error: { code: "INVALID_WORKFLOW_WAIT", message: "Invalid workflow suspension", retryable: false },
            });
            return;
          }
          resolve({ ok: true, suspend: wait.data, exitCode, killedByCancel: false });
          return;
        }
        if (result.continueAsNew !== undefined) {
          if (!result.ok || opts.payload.workflowResumes === undefined) {
            resolve({
              ok: false, exitCode, killedByCancel: false,
              error: { code: "INVALID_WORKFLOW_CONTINUE", message: "Invalid continueAsNew request", retryable: false },
            });
            return;
          }
          resolve({ ok: true, continueAsNew: result.continueAsNew, exitCode, killedByCancel: false });
          return;
        }
        resolve({ ...result, exitCode, killedByCancel: false });
        return;
      }

      resolve({
        ok: false,
        exitCode,
        killedByCancel,
        error: {
          code: killedByCancel
            ? "CANCELLED_OR_TIMEOUT"
            : exitCode === 137
              ? "OOM_KILLED"
              : "CHILD_PROCESS_CRASH",
          message: killedByCancel
            ? "Attempt terminated by cancel or timeout"
            : processError?.message || stderrTail.trim() || `Child exited with code ${exitCode}`,
          retryable: !killedByCancel,
          exitCode: exitCode ?? 1,
        },
      });
    };
    forceResolveClose = onFinished;
    child.on("close", onFinished);
  });

  return {
    attemptId: opts.payload.attemptId,
    leaseId: opts.payload.leaseId,
    promise,
    cancel: () => forceKill(),
  };
}
