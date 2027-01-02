import {
  INLINE_PAYLOAD_LIMIT_BYTES,
  PayloadRefSchema,
  WorkflowContinueAsNewSchema,
  WorkflowWaitSchema,
  type ExecutePayload,
  type LogEntry,
  type PayloadRef,
  type StructuredTaskError,
  type WorkflowContinueAsNew,
  type WorkflowWait,
} from "@flaretask/protocol";
import type { TaskContext, TaskLogger } from "./context.js";
import { isAbortTaskRunError } from "./errors.js";
import {
  installTaskRuntimeStore,
  runWithTaskRuntime,
  type RuntimeStoreAdapter,
  type TaskRuntimeContext,
} from "./runtime-context.js";
import type { AnyDefinedTask } from "./task.js";

const WORKFLOW_SUSPEND_SYMBOL = Symbol.for("@flaretask/workflow/suspend");
const WORKFLOW_CONTINUE_SYMBOL = Symbol.for("@flaretask/workflow/continue-as-new");
const INLINE_STEP_LIMIT_BYTES = 128 * 1024;
const MAX_CAPTURED_LOGS = 5_000;
const LOG_FLUSH_INTERVAL_MS = 2_500;

export interface WorkerExecutorEnv {
  /** Optional Service Binding back to the Control Plane Worker for zero-hop callbacks. */
  CONTROL_PLANE?: { fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> };
  CONTROL_PLANE_CALLBACK_URL?: string;
  /** Exact SHA-256 of the deployed worker-entry.mjs bundle (injected by deployer/Miniflare). */
  FLARETASK_WORKER_SHA256?: string;
}

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface WorkerExecutorConfig {
  releaseId: string;
  workerBundleSha256: string;
  tasks: ReadonlyMap<string, AnyDefinedTask> | Record<string, AnyDefinedTask>;
  /** Optional custom fetch override (used in unit tests). */
  fetchImpl?: typeof fetch;
}

interface WorkerExecuteRequest {
  executePayload: ExecutePayload;
  secrets?: Record<string, string>;
  callbackBaseUrl?: string;
  expectedBundleSha256?: string;
}

type AsyncHooksLike = {
  AsyncLocalStorage: new <T>() => RuntimeStoreAdapter<T>;
};

let alsInitPromise: Promise<AsyncHooksLike | null> | null = null;
let envOverlayStore: RuntimeStoreAdapter<Record<string, string>> | null = null;
let envProxyInstalled = false;

async function ensureAsyncLocalStorage(): Promise<AsyncHooksLike | null> {
  if (alsInitPromise) return alsInitPromise;
  alsInitPromise = (async () => {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const builtin = proc?.getBuiltinModule?.("node:async_hooks") as AsyncHooksLike | undefined;
    if (builtin?.AsyncLocalStorage) {
      installTaskRuntimeStore(new builtin.AsyncLocalStorage<TaskRuntimeContext>());
      envOverlayStore = new builtin.AsyncLocalStorage<Record<string, string>>();
      return builtin;
    }
    try {
      const modName = "node:async_hooks";
      const mod = (await import(/* @vite-ignore */ modName)) as AsyncHooksLike;
      if (mod?.AsyncLocalStorage) {
        installTaskRuntimeStore(new mod.AsyncLocalStorage<TaskRuntimeContext>());
        envOverlayStore = new mod.AsyncLocalStorage<Record<string, string>>();
        return mod;
      }
    } catch {
      // Fallback store from runtime-context.ts stays active
    }
    return null;
  })();
  return alsInitPromise;
}

function installScopedProcessEnvProxy(): void {
  if (envProxyInstalled || !envOverlayStore) return;
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  if (!proc || !proc.env) return;
  const baseEnv = proc.env;
  const store = envOverlayStore;
  try {
    const proxy = new Proxy(baseEnv, {
      get(target, prop, receiver) {
        if (typeof prop === "string") {
          const scoped = store.getStore();
          if (scoped && Object.prototype.hasOwnProperty.call(scoped, prop)) {
            return scoped[prop];
          }
        }
        return Reflect.get(target, prop, receiver);
      },
      has(target, prop) {
        if (typeof prop === "string") {
          const scoped = store.getStore();
          if (scoped && Object.prototype.hasOwnProperty.call(scoped, prop)) {
            return true;
          }
        }
        return Reflect.has(target, prop);
      },
      ownKeys(target) {
        const scoped = store.getStore();
        if (!scoped) return Reflect.ownKeys(target);
        return [...new Set([...Reflect.ownKeys(target), ...Object.keys(scoped)])];
      },
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop === "string") {
          const scoped = store.getStore();
          if (scoped && Object.prototype.hasOwnProperty.call(scoped, prop)) {
            return { enumerable: true, configurable: true, value: scoped[prop] };
          }
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
      set(target, prop, value) {
        if (typeof prop === "string") {
          const scoped = store.getStore();
          if (scoped) {
            scoped[prop] = String(value);
            return true;
          }
        }
        return Reflect.set(target, prop, value);
      },
    });
    Object.defineProperty(proc, "env", {
      value: proxy,
      configurable: true,
      writable: true,
    });
    envProxyInstalled = true;
  } catch {
    // Some runtimes lock process.env; handled per-attempt below
  }
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function makeControlPlaneFetch(
  env: WorkerExecutorEnv,
  callbackBaseUrl: string,
  overrideFetch?: typeof fetch
): { cbBase: string; cpFetch: typeof fetch } {
  const cbBase = callbackBaseUrl.replace(/\/+$/, "");
  const cpOrigin = URL.canParse(cbBase) ? new URL(cbBase).origin : "";
  const binding = env.CONTROL_PLANE;
  const fallback = overrideFetch ?? globalThis.fetch.bind(globalThis);

  const cpFetch: typeof fetch = (input, init) => {
    if (binding && cpOrigin) {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (URL.canParse(urlStr) && new URL(urlStr).origin === cpOrigin) {
        return binding.fetch(input, init);
      }
    }
    return fallback(input, init);
  };
  return { cbBase, cpFetch };
}

async function hydratePayloadRef(
  ref: PayloadRef,
  label: "input" | "step",
  cpFetch: typeof fetch,
  signal: AbortSignal
): Promise<unknown> {
  if (ref.kind === "inline") return ref.json;
  if (!ref.presignedGetUrl) {
    throw new Error(`Missing signed download URL for R2 ${label}`);
  }
  const res = await cpFetch(ref.presignedGetUrl, { signal });
  if (!res.ok) {
    throw new Error(`Failed to hydrate R2 ${label} (${res.status})`);
  }
  const rawBytes = new Uint8Array(await res.arrayBuffer());
  const actualSha = await sha256HexBytes(rawBytes);
  if (actualSha !== ref.sha256.toLowerCase()) {
    throw new Error(`Claim-Check R2 ${label} SHA-256 mismatch`);
  }
  return JSON.parse(new TextDecoder().decode(rawBytes)) as unknown;
}

async function serializePayloadRef(
  value: unknown,
  artifactName: string,
  limitBytes: number,
  cbBase: string,
  attemptToken: string,
  cpFetch: typeof fetch,
  signal: AbortSignal
): Promise<PayloadRef> {
  const bytes = new TextEncoder().encode(JSON.stringify(value ?? null));
  if (bytes.byteLength <= limitBytes) {
    return { kind: "inline", json: value ?? null, sizeBytes: bytes.byteLength };
  }
  const res = await cpFetch(
    `${cbBase}/v1/artifacts/upload?name=${encodeURIComponent(artifactName)}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${attemptToken}`,
      },
      body: bytes,
      signal,
    }
  );
  if (!res.ok) {
    throw new Error(`Large payload upload failed (${res.status})`);
  }
  const up = (await res.json()) as Record<string, unknown>;
  return PayloadRefSchema.parse({
    kind: "r2",
    r2Key: up.r2Key,
    sha256: up.sha256,
    sizeBytes: up.sizeBytes,
    presignedGetUrl: up.downloadUrl,
  });
}

/**
 * Native Cloudflare Workers V8 Isolate executor handler for FlareTask I/O tasks.
 *
 * Runs inside the user's Companion Worker (`{controlPlane}-exec`) bound privately via
 * Service Binding `WORKER_EXECUTOR`. Waiting on external HTTP/AI/DB I/O costs $0 compute!
 */
export function createWorkerExecutorHandler(config: WorkerExecutorConfig) {
  const taskMap: ReadonlyMap<string, AnyDefinedTask> =
    config.tasks instanceof Map ? config.tasks : new Map(Object.entries(config.tasks));
  const activeAttempts = new Map<string, { leaseId: string; ac: AbortController }>();

  async function runWorkerAttempt(
    payload: ExecutePayload,
    secrets: Record<string, string>,
    cbBase: string,
    cpFetch: typeof fetch,
    ac: AbortController
  ): Promise<void> {
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${payload.attemptToken}`,
    };

    const bufferedLogs: LogEntry[] = [];
    let capturedLogs = 0;
    let logFlushChain: Promise<void> = Promise.resolve();
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let logFlushTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    function pushLog(level: "debug" | "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) {
      if (capturedLogs >= MAX_CAPTURED_LOGS) return;
      capturedLogs++;
      bufferedLogs.push({
        ts: Date.now(),
        stream: "sdk",
        level,
        message: message.slice(0, 32_768),
        ...(meta ? { meta } : {}),
      });
    }

    function enqueueLogFlush(finalFlush = false): Promise<void> {
      if (bufferedLogs.length === 0) return logFlushChain;
      while (bufferedLogs.length > 0) {
        const batch = bufferedLogs.splice(0, 500);
        logFlushChain = logFlushChain.then(async () => {
          await cpFetch(`${cbBase}/v1/logs/ingest`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({
              runId: payload.runId,
              attemptId: payload.attemptId,
              entries: batch,
            }),
          }).catch(() => {});
        });
        if (!finalFlush) break;
      }
      return logFlushChain;
    }

    const stopTimers = () => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (logFlushTimer) clearInterval(logFlushTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      heartbeatTimer = null;
      logFlushTimer = null;
      timeoutTimer = null;
    };

    try {
      // 1. ACK attempt immediately so SchedulerDO transitions leased -> running
      const ackRes = await cpFetch(`${cbBase}/v1/attempts/ack`, {
        method: "POST",
        headers: authHeaders,
        body: "{}",
      });
      if (!ackRes.ok) {
        return;
      }

      // 2. Start heartbeat & periodic log flush timers
      const hbMs = Math.min(15_000, Math.max(5_000, Math.floor((payload.leaseDurationSec * 1000) / 3)));
      heartbeatTimer = setInterval(() => {
        void cpFetch(`${cbBase}/v1/attempts/heartbeat`, {
          method: "POST",
          headers: authHeaders,
          body: "{}",
        })
          .then(async (res) => {
            if (!res.ok) return;
            const data = (await res.json().catch(() => null)) as {
              valid?: boolean;
              shouldCancel?: boolean;
              results?: Array<{
                attemptId?: string;
                leaseId?: string;
                valid?: boolean;
                shouldCancel?: boolean;
              }>;
            } | null;
            const item = data?.results?.find(
              (r) => r.attemptId === payload.attemptId && (!r.leaseId || r.leaseId === payload.leaseId)
            ) ?? data;
            if (item && (item.valid === false || item.shouldCancel === true)) {
              ac.abort(new Error("Attempt cancelled or lease invalidated"));
            }
          })
          .catch(() => {});
      }, hbMs);

      logFlushTimer = setInterval(() => {
        void enqueueLogFlush(false);
      }, LOG_FLUSH_INTERVAL_MS);

      timeoutTimer = setTimeout(() => {
        ac.abort(new Error(`Task timed out after ${payload.timeoutSec}s`));
      }, payload.timeoutSec * 1000);

      const taskDef = taskMap.get(payload.taskId);
      if (!taskDef) {
        throw Object.assign(new Error(`Task "${payload.taskId}" not found in Worker executor bundle`), {
          __abortTaskRun: true,
          code: "WORKER_TASK_NOT_FOUND",
        });
      }

      const taskLogger: TaskLogger = {
        debug: (m, meta) => pushLog("debug", m, meta),
        info: (m, meta) => pushLog("info", m, meta),
        warn: (m, meta) => pushLog("warn", m, meta),
        error: (m, meta) => pushLog("error", m, meta),
      };

      const rawInput = await hydratePayloadRef(payload.input, "input", cpFetch, ac.signal);
      let validatedInput: unknown = rawInput;
      let schemaFailed = false;
      if (taskDef.schema && typeof taskDef.schema.safeParse === "function") {
        const parsed = taskDef.schema.safeParse(rawInput);
        if (!parsed.success) {
          schemaFailed = true;
          const schemaErr = new Error(`Schema validation failed: ${parsed.error.message}`);
          schemaErr.name = "SchemaValidationError";
          throw Object.assign(schemaErr, { __schemaFailed: true });
        }
        validatedInput = parsed.data;
      }

      const maxAttempts = payload.maxAttempts ?? 3;
      const ctx: TaskContext = {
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
            if (Object.prototype.hasOwnProperty.call(steps, stepKey)) {
              return (await hydratePayloadRef(steps[stepKey]!, "step", cpFetch, ac.signal)) as T;
            }
            const value = await fn();
            const safeStep = String(stepKey).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
            const outputRef = await serializePayloadRef(
              value,
              `__step_${safeStep}.json`,
              INLINE_STEP_LIMIT_BYTES,
              cbBase,
              payload.attemptToken,
              cpFetch,
              ac.signal
            );
            const commit = await cpFetch(`${cbBase}/v1/attempts/step`, {
              method: "POST",
              signal: ac.signal,
              headers: authHeaders,
              body: JSON.stringify({ stepKey, output: outputRef }),
            });
            const body = commit.ok
              ? ((await commit.json().catch(() => null)) as { accepted?: boolean } | null)
              : null;
            if (!commit.ok || !body?.accepted) {
              throw new Error(`Step commit rejected (${commit.status})`);
            }
            return value;
          },
        },
        artifacts: {
          upload: async (name, data, options) => {
            const bytes =
              typeof data === "string"
                ? new TextEncoder().encode(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            const upRes = await cpFetch(
              `${cbBase}/v1/artifacts/upload?name=${encodeURIComponent(name)}`,
              {
                method: "POST",
                headers: {
                  "content-type": options?.contentType ?? "application/octet-stream",
                  authorization: `Bearer ${payload.attemptToken}`,
                },
                body: bytes,
                signal: ac.signal,
              }
            );
            if (!upRes.ok) {
              throw new Error(`Artifact upload failed (${upRes.status}): ${await upRes.text()}`);
            }
            return (await upRes.json()) as {
              id: string;
              r2Key: string;
              sha256: string;
              sizeBytes: number;
              contentType: string;
            };
          },
        },
      };

      const runtimeCtx: TaskRuntimeContext = {
        runId: payload.runId,
        attemptId: payload.attemptId,
        attemptNumber: payload.attemptNumber,
        maxAttempts,
        releaseId: payload.releaseId,
        idempotencyKey: payload.idempotencyKey,
        attemptToken: payload.attemptToken,
        workflowResumes: payload.workflowResumes,
        controlPlaneUrl: cbBase,
        signal: ac.signal,
        logger: taskLogger,
        fetchImpl: cpFetch,
      };

      const runInsideScopes = async <R>(fn: () => Promise<R>): Promise<R> => {
        if (envOverlayStore && envProxyInstalled) {
          return envOverlayStore.run({ ...secrets }, () => runWithTaskRuntime(runtimeCtx, fn));
        }
        const procEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
        if (procEnv) {
          for (const [k, v] of Object.entries(secrets)) {
            if (typeof v === "string") procEnv[k] = v;
          }
        }
        return runWithTaskRuntime(runtimeCtx, fn);
      };

      try {
        const result = await runInsideScopes(async () => {
          if (typeof taskDef.onStartAttempt === "function") {
            await taskDef.onStartAttempt({ payload: validatedInput, ctx });
          }
          const out = await taskDef.run(validatedInput, ctx);
          const rec =
            out && (typeof out === "object" || typeof out === "function")
              ? (out as Record<symbol, unknown>)
              : null;
          if (rec && rec[WORKFLOW_SUSPEND_SYMBOL] !== undefined) {
            return { kind: "suspend" as const, wait: rec[WORKFLOW_SUSPEND_SYMBOL] };
          }
          if (rec && rec[WORKFLOW_CONTINUE_SYMBOL] !== undefined) {
            return {
              kind: "continue" as const,
              continuation: rec[WORKFLOW_CONTINUE_SYMBOL] as { input: unknown; delayMs?: number },
            };
          }
          if (typeof taskDef.onSuccess === "function") {
            await taskDef.onSuccess({ payload: validatedInput, output: out, ctx });
          }
          return { kind: "output" as const, output: out };
        });

        stopTimers();
        await enqueueLogFlush(true);

        if (result.kind === "suspend") {
          const parsedWait = WorkflowWaitSchema.safeParse(result.wait);
          if (!parsedWait.success || payload.workflowResumes === undefined) {
            throw Object.assign(new Error("Invalid workflow suspension"), {
              __abortTaskRun: true,
              code: "INVALID_WORKFLOW_WAIT",
            });
          }
          await cpFetch(`${cbBase}/v1/attempts/complete`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ ok: true, suspend: parsedWait.data }),
          });
          return;
        }

        if (result.kind === "continue") {
          if (payload.workflowResumes === undefined) {
            throw Object.assign(new Error("Only workflow runs may call continueAsNew()"), {
              __abortTaskRun: true,
              code: "INVALID_WORKFLOW_CONTINUE",
            });
          }
          const nextInputRef = await serializePayloadRef(
            result.continuation.input,
            "__continue_input.json",
            INLINE_PAYLOAD_LIMIT_BYTES,
            cbBase,
            payload.attemptToken,
            cpFetch,
            ac.signal
          );
          const continueAsNew: WorkflowContinueAsNew = WorkflowContinueAsNewSchema.parse({
            input: nextInputRef,
            ...(result.continuation.delayMs !== undefined
              ? { delayMs: result.continuation.delayMs }
              : {}),
          });
          await cpFetch(`${cbBase}/v1/attempts/complete`, {
            method: "POST",
            headers: authHeaders,
            body: JSON.stringify({ ok: true, continueAsNew }),
          });
          return;
        }

        const outputRef = await serializePayloadRef(
          result.output,
          "__output.json",
          INLINE_PAYLOAD_LIMIT_BYTES,
          cbBase,
          payload.attemptToken,
          cpFetch,
          ac.signal
        );
        await cpFetch(`${cbBase}/v1/attempts/complete`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ ok: true, output: outputRef }),
        });
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        const errRec = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
        const isSchema = schemaFailed || Boolean(errRec?.__schemaFailed);
        const isAbort = isAbortTaskRunError(err);
        let retryable = !ac.signal.aborted && !isAbort && !isSchema;
        let retryAtMs: number | undefined;

        if (!isSchema && !isAbort && !ac.signal.aborted && typeof taskDef.catchError === "function") {
          try {
            const decision = await runInsideScopes(async () =>
              taskDef.catchError!({ payload: validatedInput, error: err, ctx })
            );
            if (decision?.skipRetrying === true) {
              retryable = false;
            } else if (decision?.retryAt != null) {
              const ts =
                decision.retryAt instanceof Date
                  ? decision.retryAt.getTime()
                  : new Date(decision.retryAt).getTime();
              if (Number.isFinite(ts) && ts > 0) retryAtMs = Math.round(ts);
            }
          } catch {
            // Preserve primary error
          }
        }

        const isFinalFailure = !retryable || payload.attemptNumber >= maxAttempts;
        if (isFinalFailure && !isSchema && typeof taskDef.onFailure === "function") {
          try {
            await runInsideScopes(async () =>
              taskDef.onFailure!({ payload: validatedInput, error: err, ctx })
            );
          } catch {
            // Preserve primary error
          }
        }

        const customAbortCode =
          isAbort && errRec && typeof errRec.code === "string" && errRec.code
            ? errRec.code
            : "ABORT_TASK_RUN";
        const code = ac.signal.aborted
          ? "CANCELLED"
          : isSchema
            ? "SCHEMA_VALIDATION_ERROR"
            : isAbort
              ? customAbortCode
              : "TASK_EXECUTION_ERROR";

        const structured: StructuredTaskError = {
          code,
          message: e.message,
          stack: e.stack,
          retryable,
          ...(retryAtMs !== undefined ? { retryAtMs } : {}),
        };

        stopTimers();
        await enqueueLogFlush(true);
        await cpFetch(`${cbBase}/v1/attempts/complete`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ ok: false, error: structured }),
        }).catch(() => {});
      }
    } catch (outerErr) {
      const e = outerErr instanceof Error ? outerErr : new Error(String(outerErr));
      const errRec = outerErr && typeof outerErr === "object" ? (outerErr as Record<string, unknown>) : null;
      const isSchema = Boolean(errRec?.__schemaFailed);
      const isAbort = isAbortTaskRunError(outerErr);
      stopTimers();
      await enqueueLogFlush(true);
      await cpFetch(`${cbBase}/v1/attempts/complete`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          ok: false,
          error: {
            code: isSchema
              ? "SCHEMA_VALIDATION_ERROR"
              : isAbort && typeof errRec?.code === "string"
                ? errRec.code
                : "WORKER_EXECUTION_ERROR",
            message: e.message,
            stack: e.stack,
            retryable: !isSchema && !isAbort && !ac.signal.aborted,
          },
        }),
      }).catch(() => {});
    } finally {
      stopTimers();
      activeAttempts.delete(payload.attemptId);
    }
  }

  return {
    async fetch(
      request: Request,
      env: WorkerExecutorEnv = {},
      executionCtx?: WorkerExecutionContext
    ): Promise<Response> {
      await ensureAsyncLocalStorage();
      installScopedProcessEnvProxy();

      const activeSha = env.FLARETASK_WORKER_SHA256 ?? config.workerBundleSha256;
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/healthz") {
        return Response.json({
          ok: true,
          engine: "worker",
          releaseId: config.releaseId,
          workerBundleSha256: activeSha,
          taskIds: [...taskMap.keys()].sort(),
          activeAttempts: activeAttempts.size,
        });
      }

      if (request.method === "POST" && url.pathname === "/cancel") {
        const body = (await request.json().catch(() => null)) as {
          attemptId?: string;
          leaseId?: string;
        } | null;
        if (!body?.attemptId || !body?.leaseId) {
          return Response.json({ terminated: false, reason: "INVALID_CANCEL" }, { status: 400 });
        }
        const active = activeAttempts.get(body.attemptId);
        if (!active || active.leaseId !== body.leaseId) {
          return Response.json({ terminated: false, reason: "ATTEMPT_NOT_ACTIVE" });
        }
        active.ac.abort(new Error("cancelled_by_user"));
        return Response.json({ terminated: true });
      }

      if (request.method === "POST" && url.pathname === "/execute") {
        const req = (await request.json().catch(() => null)) as WorkerExecuteRequest | null;
        if (!req?.executePayload?.attemptId || !req.executePayload.taskId) {
          return Response.json({ accepted: false, reason: "INVALID_EXECUTE_REQUEST" }, { status: 400 });
        }
        const shaMatches =
          !req.expectedBundleSha256 ||
          activeSha.toLowerCase() === req.expectedBundleSha256.toLowerCase() ||
          (activeSha === "0".repeat(64) && config.releaseId === req.executePayload.releaseId);
        if (!shaMatches) {
          return Response.json(
            {
              accepted: false,
              reason: "WORKER_BUNDLE_MISMATCH",
              activeSha256: activeSha,
              expectedSha256: req.expectedBundleSha256,
            },
            { status: 409 }
          );
        }
        if (!taskMap.has(req.executePayload.taskId)) {
          return Response.json(
            {
              accepted: false,
              reason: "WORKER_TASK_NOT_FOUND",
              taskId: req.executePayload.taskId,
            },
            { status: 404 }
          );
        }

        const callbackBaseUrl =
          req.callbackBaseUrl ?? env.CONTROL_PLANE_CALLBACK_URL ?? "https://control-plane.internal";
        const { cbBase, cpFetch } = makeControlPlaneFetch(env, callbackBaseUrl, config.fetchImpl);

        const existing = activeAttempts.get(req.executePayload.attemptId);
        if (existing) {
          return Response.json({ accepted: true, duplicate: true, engine: "worker" }, { status: 202 });
        }

        const ac = new AbortController();
        activeAttempts.set(req.executePayload.attemptId, {
          leaseId: req.executePayload.leaseId,
          ac,
        });

        const work = runWorkerAttempt(
          req.executePayload,
          req.secrets ?? {},
          cbBase,
          cpFetch,
          ac
        );

        if (executionCtx && typeof executionCtx.waitUntil === "function") {
          executionCtx.waitUntil(work);
        } else {
          void work;
        }

        return Response.json(
          {
            accepted: true,
            engine: "worker",
            releaseId: config.releaseId,
            attemptId: req.executePayload.attemptId,
          },
          { status: 202 }
        );
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    },
  };
}
