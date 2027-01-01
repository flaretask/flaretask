import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import {
  WorkflowWaitSchema,
  type ExecutePayload,
  type StructuredTaskError,
  type WorkflowWait,
} from "@flaretask/protocol";

export interface ChildExecutionResult {
  ok: boolean;
  /** The invocation yielded. Its run is still live, with no terminal output. */
  suspend?: WorkflowWait;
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
export function spawnIsolatedAttempt(opts: RunIsolatedAttemptOptions): RunningAttemptHandle {
  const cancelGraceMs = opts.cancelGraceMs ?? 5_000;
  const maxOldSpaceMb = opts.maxOldSpaceMb ?? 1024;
  let killedByCancel = false;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;

  const bootstrapScript = `
    import { AsyncLocalStorage } from "node:async_hooks";
    import crypto from "node:crypto";
    import { register } from "node:module";
    import path from "node:path";
    import { pathToFileURL } from "node:url";

    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const boot = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    for (const [k, v] of Object.entries(boot.secrets ?? {})) {
      process.env[k] = v;
    }

    // Enable ESM resolution of external packages shipped in depsBundle/node_modules (e.g. sharp)
    if (boot.extraNodePath) {
      const hookSrc = [
        'import path from "node:path";',
        'import { pathToFileURL } from "node:url";',
        'let anchorUrl = "";',
        'export async function initialize(data) {',
        '  if (data && data.extraNodePath) {',
        '    anchorUrl = pathToFileURL(path.join(path.dirname(data.extraNodePath), "_tp_deps_anchor.mjs")).href;',
        '  }',
        '}',
        'export async function resolve(specifier, context, nextResolve) {',
        '  try {',
        '    return await nextResolve(specifier, context);',
        '  } catch (err) {',
        '    if (!anchorUrl || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || specifier.startsWith("file:")) {',
        '      throw err;',
        '    }',
        '    return await nextResolve(specifier, { ...context, parentURL: anchorUrl });',
        '  }',
        '}',
      ].join("\\n");
      register("data:text/javascript;base64," + Buffer.from(hookSrc).toString("base64"), {
        parentURL: pathToFileURL(path.join(process.cwd(), "_bootstrap.mjs")).href,
        data: { extraNodePath: boot.extraNodePath },
      });
    }

    const ac = new AbortController();
    process.on("SIGTERM", () => ac.abort(new Error("cancelled")));

    const cbBase = boot.callbackBaseUrl && !boot.callbackBaseUrl.includes("control-plane.internal")
      ? boot.callbackBaseUrl.replace(/\\/+$/, "")
      : null;

    // Install shared AsyncLocalStorage on globalThis so bundled @flaretask/sdk inside user code
    // transparently shares attempt context (logger, triggerAndWait, wait.for, retry.onThrow).
    const RUNTIME_STORE_SYMBOL = Symbol.for("@task-platform/sdk/runtime-store");
    const als = new AsyncLocalStorage();
    globalThis[RUNTIME_STORE_SYMBOL] = als;

    const taskLogger = {
      debug: (m, meta) => console.log(JSON.stringify({ level: "debug", runId: boot.payload.runId, attemptId: boot.payload.attemptId, message: m, ...(meta ? { meta } : {}) })),
      info: (m, meta) => console.log(JSON.stringify({ level: "info", runId: boot.payload.runId, attemptId: boot.payload.attemptId, message: m, ...(meta ? { meta } : {}) })),
      warn: (m, meta) => console.warn(JSON.stringify({ level: "warn", runId: boot.payload.runId, attemptId: boot.payload.attemptId, message: m, ...(meta ? { meta } : {}) })),
      error: (m, meta) => console.error(JSON.stringify({ level: "error", runId: boot.payload.runId, attemptId: boot.payload.attemptId, message: m, ...(meta ? { meta } : {}) })),
    };

    const runtimeCtx = {
      runId: boot.payload.runId,
      attemptId: boot.payload.attemptId,
      attemptNumber: boot.payload.attemptNumber,
      maxAttempts: boot.payload.maxAttempts ?? 3,
      releaseId: boot.payload.releaseId,
      idempotencyKey: boot.payload.idempotencyKey,
      attemptToken: boot.payload.attemptToken,
      workflowResumes: boot.payload.workflowResumes,
      controlPlaneUrl: cbBase ?? "",
      signal: ac.signal,
      logger: taskLogger,
    };

    // Keep results on a separate channel, even when a single result spans many pipe buffers.
    async function finish(result) {
      await new Promise((resolve, reject) => {
        process.send({ type: "attempt-result", result }, (err) => err ? reject(err) : resolve());
      });
      // Flush logs and let IPC / loader handles close naturally (especially on Windows).
      // Only force exit if the task left its own sockets, pools or timers running.
      await Promise.all([process.stdout, process.stderr].map(s => new Promise(r => s.write("", r))));
      process.exitCode = result.ok ? 0 : 1;
      if (process.connected) process.disconnect();
      setTimeout(() => process.exit(process.exitCode), 250).unref();
    }

    let matched = null;
    let validatedInput = undefined;
    let schemaFailed = false;
    let ctx = null;

    try {
      const mod = await import(pathToFileURL(boot.entryModulePath).href);
      if (typeof mod.getTaskById === "function") {
        matched = mod.getTaskById(boot.payload.taskId);
      }
      if (!matched) {
        for (const val of Object.values(mod)) {
          if (val && typeof val === "object" && val.__kind === "task_platform_task" && val.id === boot.payload.taskId) {
            matched = val;
            break;
          }
        }
      }
      if (!matched && typeof mod.default === "function") {
        matched = { run: mod.default };
      }
      if (!matched) {
        throw new Error("Task entrypoint not found: " + boot.payload.taskId);
      }

      // Never repeat a committed step if its stored result cannot be downloaded.
      async function hydrate(ref, label) {
        if (ref.kind === "inline") return ref.json;
        if (!ref.presignedGetUrl) throw new Error("Missing signed download URL for R2 " + label);
        const r2Res = await fetch(ref.presignedGetUrl, { signal: ac.signal });
        if (!r2Res.ok) throw new Error("Failed to hydrate R2 " + label + " (" + r2Res.status + ")");
        const rawBuf = Buffer.from(await r2Res.arrayBuffer());
        const actualSha = crypto.createHash("sha256").update(rawBuf).digest("hex");
        if (actualSha !== ref.sha256) {
          throw new Error("Claim-Check R2 " + label + " SHA-256 mismatch");
        }
        return JSON.parse(rawBuf.toString("utf8"));
      }
      const rawInput = await hydrate(boot.payload.input, "input");

      // Validate input against Zod schema when defined via schemaTask()
      if (matched.schema && typeof matched.schema.safeParse === "function") {
        const parsed = matched.schema.safeParse(rawInput);
        if (!parsed.success) {
          schemaFailed = true;
          const schemaErr = new Error("Schema validation failed: " + parsed.error.message);
          schemaErr.name = "SchemaValidationError";
          throw schemaErr;
        }
        validatedInput = parsed.data;
      } else {
        validatedInput = rawInput;
      }

      ctx = {
        runId: boot.payload.runId,
        attemptId: boot.payload.attemptId,
        attemptNumber: boot.payload.attemptNumber,
        maxAttempts: boot.payload.maxAttempts ?? 3,
        releaseId: boot.payload.releaseId,
        idempotencyKey: boot.payload.idempotencyKey,
        signal: ac.signal,
        logger: taskLogger,
        step: {
          run: async (stepKey, fn) => {
            const steps = boot.payload.completedSteps ?? {};
            if (Object.hasOwn(steps, stepKey)) return hydrate(steps[stepKey], "step");
            if (boot.payload.workflowResumes !== undefined && !cbBase) {
              throw new Error("Workflow checkpoints require a control plane callback URL");
            }
            const value = await fn();
            if (cbBase) {
              const serialized = JSON.stringify(value ?? null);
              const commit = await fetch(cbBase + "/v1/attempts/step", {
                method: "POST",
                signal: ac.signal,
                headers: {
                  "content-type": "application/json",
                  authorization: "Bearer " + boot.payload.attemptToken,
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
            if (cbBase) {
              const upRes = await fetch(cbBase + "/v1/artifacts/upload?name=" + encodeURIComponent(name), {
                method: "POST",
                headers: {
                  "content-type": options?.contentType ?? "application/octet-stream",
                  authorization: "Bearer " + boot.payload.attemptToken,
                },
                body: buf,
              });
              if (!upRes.ok) {
                throw new Error("Artifact upload failed (" + upRes.status + "): " + await upRes.text());
              }
              return await upRes.json();
            }
            return {
              id: "art_" + name,
              r2Key: "runs/" + boot.payload.runId + "/attempts/" + boot.payload.attemptId + "/" + name,
              sha256: crypto.createHash("sha256").update(buf).digest("hex"),
              sizeBytes: buf.byteLength,
              contentType: options?.contentType ?? "application/octet-stream",
            };
          },
        },
      };

      const outcome = await als.run(runtimeCtx, async () => {
        if (typeof matched.onStartAttempt === "function") {
          await matched.onStartAttempt({ payload: validatedInput, ctx });
        }
        const result = await matched.run(validatedInput, ctx);
        const suspend = result?.[Symbol.for("@flaretask/workflow/suspend")];
        if (suspend !== undefined) {
          if (matched.workflow !== true || boot.payload.workflowResumes === undefined) {
            throw new Error("Only workflow runs may suspend");
          }
          return { ok: true, suspend };
        }
        if (typeof matched.onSuccess === "function") {
          await matched.onSuccess({ payload: validatedInput, output: result, ctx });
        }
        return { ok: true, output: result };
      });

      await finish(outcome);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      const isAbortErr = Boolean(
        err && typeof err === "object" && (err.__abortTaskRun === true || err.name === "AbortTaskRunError")
      );
      let retryable = !ac.signal.aborted && !isAbortErr && !schemaFailed;

      if (!schemaFailed && !isAbortErr && !ac.signal.aborted && matched && ctx && typeof matched.catchError === "function") {
        try {
          const catchRes = await als.run(runtimeCtx, () =>
            matched.catchError({ payload: validatedInput, error: err, ctx })
          );
          if (catchRes && catchRes.skipRetrying === true) {
            retryable = false;
          }
        } catch {
          // Do not mask primary task error
        }
      }

      const maxAttempts = boot.payload.maxAttempts ?? 3;
      const isFinalFailure = !retryable || boot.payload.attemptNumber >= maxAttempts;
      if (isFinalFailure && !schemaFailed && matched && ctx && typeof matched.onFailure === "function") {
        try {
          await als.run(runtimeCtx, () =>
            matched.onFailure({ payload: validatedInput, error: err, ctx })
          );
        } catch {
          // Do not mask primary task error
        }
      }

      const code = ac.signal.aborted
        ? "CANCELLED"
        : schemaFailed
          ? "SCHEMA_VALIDATION_ERROR"
          : isAbortErr
            ? (typeof err.code === "string" && err.code ? err.code : "ABORT_TASK_RUN")
            : "TASK_EXECUTION_ERROR";

      await finish({
        ok: false,
        error: { code, message: e.message, stack: e.stack, retryable },
      });
    }
  `;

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

  const child: ChildProcess = spawn(
    process.execPath,
    [
      `--max-old-space-size=${maxOldSpaceMb}`,
      "--input-type=module",
      "-e",
      bootstrapScript,
    ],
    {
      cwd: opts.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    }
  );

  let processError: Error | undefined;
  child.once("error", (err) => { processError = err; });
  child.stdin?.on("error", (err) => { processError ??= err; });
  child.stdin?.end(
    JSON.stringify({
      payload: opts.payload,
      entryModulePath: opts.entryModulePath,
      secrets: opts.secrets ?? {},
      extraNodePath: opts.extraNodePath ?? null,
      callbackBaseUrl: opts.callbackBaseUrl ?? null,
    })
  );

  type AttemptResult = Pick<ChildExecutionResult, "ok" | "output" | "error" | "suspend">;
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

  async function forceKill(): Promise<void> {
    if (!killedByCancel && child.exitCode === null && child.signalCode === null) {
      killedByCancel = true;
      child.kill("SIGTERM");
      hardTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, cancelGraceMs);
      hardTimer.unref();
    }
    // Cancellation is acknowledged only after the child has actually exited.
    await promise;
  }

  const promise = new Promise<ChildExecutionResult>((resolve) => {
    child.on("close", (exitCode) => {
      clearTimeout(timeoutTimer);
      clearTimeout(hardTimer);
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
    });
  });

  return {
    attemptId: opts.payload.attemptId,
    leaseId: opts.payload.leaseId,
    promise,
    cancel: () => forceKill(),
  };
}
