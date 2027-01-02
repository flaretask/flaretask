import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  ExecutePayload,
  PayloadRef,
  StructuredTaskError,
  WorkflowWait,
} from "@flaretask/protocol";

/**
 * NOTE: Keep ALL `@flaretask/*` imports in this file strictly `import type`!
 * That guarantees `dist/attempt-bootstrap.js` compiles to a 100% standalone, zero-dependency
 * Node.js ESM script that runs identically in:
 *  1. Managed Cloudflare Containers & `RuntimeSupervisor` (`spawnIsolatedAttempt`)
 *  2. Local `flaretask dev` Pull Runner (`DevPullRunner` with `tsx`)
 *  3. Hardened `--read-only` Docker containers (`SelfHostedAgent` mounted at `/cache:ro`)
 */

export const ATTEMPT_BOOTSTRAP_CLI_FLAG = "--flaretask-attempt-bootstrap";
export const DOCKER_RESULT_PREFIX = "__FLARETASK_DOCKER_RESULT__:";
const INLINE_STEP_LIMIT_BYTES = 128 * 1024;
const RUNTIME_STORE_SYMBOL = Symbol.for("@task-platform/sdk/runtime-store");
const WORKFLOW_SUSPEND_SYMBOL = Symbol.for("@flaretask/workflow/suspend");
const WORKFLOW_CONTINUE_SYMBOL = Symbol.for("@flaretask/workflow/continue-as-new");

export interface AttemptBootstrapEnvelope {
  payload: ExecutePayload;
  /** Compiled bundle entry module path (Supervisor & Docker modes). */
  entryModulePath?: string | null;
  /** Raw source directories scanned dynamically in `flaretask dev` mode. */
  scanDirs?: string[] | null;
  secrets?: Record<string, string> | null;
  extraNodePath?: string | null;
  callbackBaseUrl?: string | null;
  resultTransport?: "ipc" | "stdout";
  logFormat?: "structured-json" | "dev-pretty";
}

export interface AttemptBootstrapOutcome {
  ok: boolean;
  output?: unknown;
  suspend?: WorkflowWait;
  continueAsNew?: { input: unknown; delayMs?: number };
  error?: StructuredTaskError;
}

interface TaskLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

interface ArtifactUploadOptions {
  contentType?: string;
}

interface TaskExecutionContext {
  runId: string;
  attemptId: string;
  attemptNumber: number;
  maxAttempts: number;
  releaseId: string;
  idempotencyKey: string;
  signal: AbortSignal;
  logger: TaskLogger;
  step: {
    run<T>(stepKey: string, fn: () => Promise<T> | T): Promise<T>;
  };
  artifacts: {
    upload(
      name: string,
      data: string | Uint8Array | Buffer,
      options?: ArtifactUploadOptions
    ): Promise<Record<string, unknown>>;
  };
}

interface RuntimeStoreContext {
  runId: string;
  attemptId: string;
  attemptNumber: number;
  maxAttempts: number;
  releaseId: string;
  idempotencyKey: string;
  attemptToken: string;
  workflowResumes: ExecutePayload["workflowResumes"];
  controlPlaneUrl: string;
  signal: AbortSignal;
  logger: TaskLogger;
}

interface CatchErrorDecision {
  skipRetrying?: boolean;
  retryAt?: Date | string | number | null;
}

interface LoadedTaskDefinition {
  id?: string;
  __kind?: string;
  workflow?: boolean;
  schema?: {
    safeParse?: (input: unknown) =>
      | { success: true; data: unknown }
      | { success: false; error: { message: string } };
  };
  run: (input: unknown, ctx: TaskExecutionContext) => Promise<unknown> | unknown;
  onStartAttempt?: (args: { payload: unknown; ctx: TaskExecutionContext }) => Promise<void> | void;
  onSuccess?: (args: {
    payload: unknown;
    output: unknown;
    ctx: TaskExecutionContext;
  }) => Promise<void> | void;
  catchError?: (args: {
    payload: unknown;
    error: unknown;
    ctx: TaskExecutionContext;
  }) => Promise<CatchErrorDecision | void> | CatchErrorDecision | void;
  onFailure?: (args: {
    payload: unknown;
    error: unknown;
    ctx: TaskExecutionContext;
  }) => Promise<void> | void;
}

interface LoadedTaskModule {
  getTaskById?: (taskId: string) => LoadedTaskDefinition | undefined;
  default?: ((input: unknown, ctx: TaskExecutionContext) => Promise<unknown> | unknown) | unknown;
  [exportName: string]: unknown;
}

function registerExtraNodePathLoader(extraNodePath: string): void {
  const hookSrc = [
    'import path from "node:path";',
    'import { pathToFileURL } from "node:url";',
    'let anchorUrl = "";',
    "export async function initialize(data) {",
    "  if (data && data.extraNodePath) {",
    '    anchorUrl = pathToFileURL(path.join(path.dirname(data.extraNodePath), "_tp_deps_anchor.mjs")).href;',
    "  }",
    "}",
    "export async function resolve(specifier, context, nextResolve) {",
    "  try {",
    "    return await nextResolve(specifier, context);",
    "  } catch (err) {",
    '    if (!anchorUrl || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:") || specifier.startsWith("file:")) {',
    "      throw err;",
    "    }",
    "    return await nextResolve(specifier, { ...context, parentURL: anchorUrl });",
    "  }",
    "}",
  ].join("\n");

  register(`data:text/javascript;base64,${Buffer.from(hookSrc, "utf8").toString("base64")}`, {
    parentURL: pathToFileURL(path.join(process.cwd(), "_bootstrap.mjs")).href,
    data: { extraNodePath },
  });
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (
      /\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !/\.(?:test|spec)\./i.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function isTaskExport(val: unknown, taskId: string): val is LoadedTaskDefinition {
  if (!val || typeof val !== "object") return false;
  const candidate = val as Record<string, unknown>;
  return (
    candidate.__kind === "task_platform_task" &&
    candidate.id === taskId &&
    typeof candidate.run === "function"
  );
}

async function resolveTaskDefinition(
  boot: AttemptBootstrapEnvelope,
  taskId: string
): Promise<LoadedTaskDefinition> {
  if (boot.entryModulePath) {
    const mod = (await import(pathToFileURL(boot.entryModulePath).href)) as LoadedTaskModule;
    if (typeof mod.getTaskById === "function") {
      const byHelper = mod.getTaskById(taskId);
      if (byHelper && typeof byHelper.run === "function") return byHelper;
    }
    for (const val of Object.values(mod)) {
      if (isTaskExport(val, taskId)) return val;
    }
    if (typeof mod.default === "function") {
      return {
        run: mod.default as (input: unknown, ctx: TaskExecutionContext) => Promise<unknown> | unknown,
      };
    }
    throw new Error(`Task entrypoint not found: ${taskId}`);
  }

  const dirs = boot.scanDirs && boot.scanDirs.length > 0 ? boot.scanDirs : ["./workers"];
  for (const relDir of dirs) {
    const files = walkSourceFiles(path.resolve(process.cwd(), relDir));
    for (const file of files) {
      const mod = (await import(pathToFileURL(file).href)) as LoadedTaskModule;
      if (typeof mod.getTaskById === "function") {
        const byHelper = mod.getTaskById(taskId);
        if (byHelper && typeof byHelper.run === "function") return byHelper;
      }
      for (const val of Object.values(mod)) {
        if (isTaskExport(val, taskId)) return val;
      }
    }
  }
  throw new Error(`Task not found locally: ${taskId}`);
}

function createTaskLogger(
  runId: string,
  attemptId: string,
  format: "structured-json" | "dev-pretty"
): TaskLogger {
  if (format === "dev-pretty") {
    return {
      debug: (m, meta) => console.log("[debug]", m, meta ?? ""),
      info: (m, meta) => console.log("[info]", m, meta ?? ""),
      warn: (m, meta) => console.warn("[warn]", m, meta ?? ""),
      error: (m, meta) => console.error("[error]", m, meta ?? ""),
    };
  }
  const emit = (
    fn: (...args: unknown[]) => void,
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>
  ) => {
    fn(
      JSON.stringify({
        level,
        runId,
        attemptId,
        message,
        ...(meta ? { meta } : {}),
      })
    );
  };
  return {
    debug: (m, meta) => emit(console.log, "debug", m, meta),
    info: (m, meta) => emit(console.log, "info", m, meta),
    warn: (m, meta) => emit(console.warn, "warn", m, meta),
    error: (m, meta) => emit(console.error, "error", m, meta),
  };
}

async function hydratePayloadRef(
  ref: PayloadRef,
  label: "input" | "step",
  signal: AbortSignal
): Promise<unknown> {
  if (ref.kind === "inline") return ref.json;
  if (!ref.presignedGetUrl) {
    throw new Error(`Missing signed download URL for R2 ${label}`);
  }
  const r2Res = await fetch(ref.presignedGetUrl, { signal });
  if (!r2Res.ok) {
    throw new Error(`Failed to hydrate R2 ${label} (${r2Res.status})`);
  }
  const rawBuf = Buffer.from(await r2Res.arrayBuffer());
  const actualSha = crypto.createHash("sha256").update(rawBuf).digest("hex");
  if (actualSha !== ref.sha256) {
    throw new Error(`Claim-Check R2 ${label} SHA-256 mismatch`);
  }
  return JSON.parse(rawBuf.toString("utf8")) as unknown;
}

async function serializeStepOutput(
  val: unknown,
  stepKey: string,
  cbBase: string | null,
  attemptToken: string,
  signal: AbortSignal
): Promise<PayloadRef> {
  const serialized = JSON.stringify(val ?? null);
  const bytes = Buffer.from(serialized, "utf8");
  if (bytes.byteLength <= INLINE_STEP_LIMIT_BYTES || !cbBase) {
    return { kind: "inline", json: val ?? null, sizeBytes: bytes.byteLength };
  }
  const safeStep = String(stepKey).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  const upRes = await fetch(
    `${cbBase}/v1/artifacts/upload?name=__step_${encodeURIComponent(safeStep)}.json`,
    {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${attemptToken}`,
      },
      body: bytes,
    }
  );
  if (!upRes.ok) {
    throw new Error(`Large step upload failed (${upRes.status})`);
  }
  const up = (await upRes.json()) as { r2Key: string; sha256: string; sizeBytes: number };
  return {
    kind: "r2",
    r2Key: up.r2Key,
    sha256: up.sha256,
    sizeBytes: up.sizeBytes,
  };
}

export async function executeAttemptBootstrap(
  boot: AttemptBootstrapEnvelope,
  ac: AbortController = new AbortController()
): Promise<AttemptBootstrapOutcome> {
  for (const [k, v] of Object.entries(boot.secrets ?? {})) {
    if (typeof v === "string") process.env[k] = v;
  }

  if (boot.extraNodePath) {
    registerExtraNodePathLoader(boot.extraNodePath);
  }

  const cbBase =
    boot.callbackBaseUrl && !boot.callbackBaseUrl.includes("control-plane.internal")
      ? boot.callbackBaseUrl.replace(/\/+$/, "")
      : null;

  const als = new AsyncLocalStorage<RuntimeStoreContext>();
  (globalThis as Record<symbol, unknown>)[RUNTIME_STORE_SYMBOL] = als;

  const { payload } = boot;
  const maxAttempts = payload.maxAttempts ?? 3;
  const taskLogger = createTaskLogger(
    payload.runId,
    payload.attemptId,
    boot.logFormat ?? "structured-json"
  );

  const runtimeCtx: RuntimeStoreContext = {
    runId: payload.runId,
    attemptId: payload.attemptId,
    attemptNumber: payload.attemptNumber,
    maxAttempts,
    releaseId: payload.releaseId,
    idempotencyKey: payload.idempotencyKey,
    attemptToken: payload.attemptToken,
    workflowResumes: payload.workflowResumes,
    controlPlaneUrl: cbBase ?? "",
    signal: ac.signal,
    logger: taskLogger,
  };

  let matched: LoadedTaskDefinition | null = null;
  let validatedInput: unknown = undefined;
  let schemaFailed = false;
  let ctx: TaskExecutionContext | null = null;

  try {
    matched = await resolveTaskDefinition(boot, payload.taskId);
    const rawInput = await hydratePayloadRef(payload.input, "input", ac.signal);

    if (matched.schema && typeof matched.schema.safeParse === "function") {
      const parsed = matched.schema.safeParse(rawInput);
      if (!parsed.success) {
        schemaFailed = true;
        const schemaErr = new Error(`Schema validation failed: ${parsed.error.message}`);
        schemaErr.name = "SchemaValidationError";
        throw schemaErr;
      }
      validatedInput = parsed.data;
    } else {
      validatedInput = rawInput;
    }

    ctx = {
      runId: payload.runId,
      attemptId: payload.attemptId,
      attemptNumber: payload.attemptNumber,
      maxAttempts,
      releaseId: payload.releaseId,
      idempotencyKey: payload.idempotencyKey,
      signal: ac.signal,
      logger: taskLogger,
      step: {
        run: async <T>(stepKey: string, fn: () => Promise<T> | T): Promise<T> => {
          const steps = payload.completedSteps ?? {};
          if (Object.hasOwn(steps, stepKey)) {
            return (await hydratePayloadRef(steps[stepKey]!, "step", ac.signal)) as T;
          }
          if (payload.workflowResumes !== undefined && !cbBase) {
            throw new Error("Workflow checkpoints require a control plane callback URL");
          }
          const value = await fn();
          if (cbBase) {
            const output = await serializeStepOutput(
              value,
              stepKey,
              cbBase,
              payload.attemptToken,
              ac.signal
            );
            const commit = await fetch(`${cbBase}/v1/attempts/step`, {
              method: "POST",
              signal: ac.signal,
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${payload.attemptToken}`,
              },
              body: JSON.stringify({ stepKey, output }),
            });
            const body = commit.ok
              ? ((await commit.json().catch(() => null)) as { accepted?: boolean } | null)
              : null;
            if (!commit.ok || !body?.accepted) {
              throw new Error(`Step commit rejected (${commit.status})`);
            }
          }
          return value;
        },
      },
      artifacts: {
        upload: async (name, data, options) => {
          const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
          if (cbBase) {
            const upRes = await fetch(
              `${cbBase}/v1/artifacts/upload?name=${encodeURIComponent(name)}`,
              {
                method: "POST",
                headers: {
                  "content-type": options?.contentType ?? "application/octet-stream",
                  authorization: `Bearer ${payload.attemptToken}`,
                },
                body: buf,
              }
            );
            if (!upRes.ok) {
              throw new Error(
                `Artifact upload failed (${upRes.status}): ${await upRes.text()}`
              );
            }
            return (await upRes.json()) as Record<string, unknown>;
          }
          return {
            id: `art_${name}`,
            name,
            r2Key: `runs/${payload.runId}/attempts/${payload.attemptId}/${name}`,
            sha256: crypto.createHash("sha256").update(buf).digest("hex"),
            sizeBytes: buf.byteLength,
            contentType: options?.contentType ?? "application/octet-stream",
          };
        },
      },
    };

    const activeTask = matched;
    const activeCtx = ctx;
    return await als.run(runtimeCtx, async (): Promise<AttemptBootstrapOutcome> => {
      if (typeof activeTask.onStartAttempt === "function") {
        await activeTask.onStartAttempt({ payload: validatedInput, ctx: activeCtx });
      }
      const result = await activeTask.run(validatedInput, activeCtx);
      const rec =
        result && (typeof result === "object" || typeof result === "function")
          ? (result as Record<symbol, unknown>)
          : null;
      const suspendCandidate = rec ? rec[WORKFLOW_SUSPEND_SYMBOL] : undefined;
      if (suspendCandidate !== undefined) {
        if (activeTask.workflow !== true || payload.workflowResumes === undefined) {
          throw new Error("Only workflow runs may suspend");
        }
        return { ok: true, suspend: suspendCandidate as WorkflowWait };
      }
      const continueCandidate = rec ? rec[WORKFLOW_CONTINUE_SYMBOL] : undefined;
      if (continueCandidate !== undefined) {
        if (activeTask.workflow !== true || payload.workflowResumes === undefined) {
          throw new Error("Only workflow runs may call continueAsNew()");
        }
        return {
          ok: true,
          continueAsNew: continueCandidate as { input: unknown; delayMs?: number },
        };
      }
      if (typeof activeTask.onSuccess === "function") {
        await activeTask.onSuccess({ payload: validatedInput, output: result, ctx: activeCtx });
      }
      return { ok: true, output: result };
    });
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    const errRecord = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
    const isAbortErr = Boolean(
      errRecord &&
        (errRecord.__abortTaskRun === true || errRecord.name === "AbortTaskRunError")
    );
    let retryable = !ac.signal.aborted && !isAbortErr && !schemaFailed;
    let retryAtMs: number | undefined = undefined;

    if (
      !schemaFailed &&
      !isAbortErr &&
      !ac.signal.aborted &&
      matched &&
      ctx &&
      typeof matched.catchError === "function"
    ) {
      const activeTask = matched;
      const activeCtx = ctx;
      try {
        const catchRes = await als.run(runtimeCtx, () =>
          activeTask.catchError!({ payload: validatedInput, error: err, ctx: activeCtx })
        );
        if (catchRes && catchRes.skipRetrying === true) {
          retryable = false;
        } else if (catchRes && catchRes.retryAt != null) {
          const ts =
            catchRes.retryAt instanceof Date
              ? catchRes.retryAt.getTime()
              : new Date(catchRes.retryAt).getTime();
          if (Number.isFinite(ts) && ts > 0) {
            retryAtMs = Math.round(ts);
          }
        }
      } catch {
        // Do not mask primary task error
      }
    }

    const isFinalFailure = !retryable || payload.attemptNumber >= maxAttempts;
    if (
      isFinalFailure &&
      !schemaFailed &&
      matched &&
      ctx &&
      typeof matched.onFailure === "function"
    ) {
      const activeTask = matched;
      const activeCtx = ctx;
      try {
        await als.run(runtimeCtx, () =>
          activeTask.onFailure!({ payload: validatedInput, error: err, ctx: activeCtx })
        );
      } catch {
        // Do not mask primary task error
      }
    }

    const customAbortCode =
      isAbortErr && errRecord && typeof errRecord.code === "string" && errRecord.code
        ? errRecord.code
        : "ABORT_TASK_RUN";
    const code = ac.signal.aborted
      ? "CANCELLED"
      : schemaFailed
        ? "SCHEMA_VALIDATION_ERROR"
        : isAbortErr
          ? customAbortCode
          : "TASK_EXECUTION_ERROR";

    return {
      ok: false,
      error: {
        code,
        message: e.message,
        stack: e.stack,
        retryable,
        ...(retryAtMs !== undefined ? { retryAtMs } : {}),
      },
    };
  }
}

async function deliverBootstrapOutcome(
  outcome: AttemptBootstrapOutcome,
  transport: "ipc" | "stdout"
): Promise<void> {
  if (transport === "stdout" || typeof process.send !== "function") {
    process.stdout.write(`\n${DOCKER_RESULT_PREFIX}${JSON.stringify(outcome)}\n`);
  } else {
    await new Promise<void>((resolve, reject) => {
      process.send!({ type: "attempt-result", result: outcome }, (err: Error | null) =>
        err ? reject(err) : resolve()
      );
    });
  }
  await Promise.all(
    [process.stdout, process.stderr].map(
      (s) => new Promise<void>((resolve) => { s.write("", () => resolve()); })
    )
  );
  process.exitCode = outcome.ok ? 0 : 1;
  if (process.connected) process.disconnect();
  setTimeout(() => process.exit(process.exitCode), 250).unref();
}

let bootstrapStarted = false;

export async function runAttemptBootstrapFromStdin(): Promise<void> {
  if (bootstrapStarted) return;
  bootstrapStarted = true;

  const ac = new AbortController();
  process.on("SIGTERM", () => ac.abort(new Error("cancelled")));

  let transport: "ipc" | "stdout" = typeof process.send === "function" ? "ipc" : "stdout";
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const boot = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AttemptBootstrapEnvelope;
    transport = boot.resultTransport ?? transport;
    const outcome = await executeAttemptBootstrap(boot, ac);
    await deliverBootstrapOutcome(outcome, transport);
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    await deliverBootstrapOutcome(
      {
        ok: false,
        error: {
          code: "BOOTSTRAP_FATAL_ERROR",
          message: e.message,
          stack: e.stack,
          retryable: true,
        },
      },
      transport
    );
  }
}

if (process.argv.includes(ATTEMPT_BOOTSTRAP_CLI_FLAG)) {
  void runAttemptBootstrapFromStdin();
}
