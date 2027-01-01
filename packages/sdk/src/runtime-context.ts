import type { ReleaseMode, WorkflowResume } from "@flaretask/protocol";
import type { TaskLogger } from "./context.js";

/**
 * Active task attempt runtime state propagated across async boundaries.
 * Stored on `globalThis[Symbol.for(...)]` so bundled task code and host runtime
 * executors share the exact same AsyncLocalStorage context.
 */
export interface TaskRuntimeContext {
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly releaseId: string;
  readonly idempotencyKey: string;
  readonly attemptToken: string;
  readonly controlPlaneUrl: string;
  readonly parentRunId?: string;
  /** Present only on runners that support durable workflow suspension. */
  readonly workflowResumes?: Readonly<Record<string, WorkflowResume>>;
  readonly signal: AbortSignal;
  readonly logger: TaskLogger;
  readonly fetchImpl?: typeof fetch;
}

export interface SdkGlobalConfig {
  apiUrl?: string;
  apiKey?: string;
  taskContentHash?: string;
  preferredReleaseId?: string;
  defaultReleaseMode?: ReleaseMode;
  fetchImpl?: typeof fetch;
}

export interface RuntimeStoreAdapter<T = TaskRuntimeContext> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

const RUNTIME_STORE_SYMBOL = Symbol.for("@task-platform/sdk/runtime-store");
const GLOBAL_CONFIG_SYMBOL = Symbol.for("@flaretask/sdk/global-config");

function createFallbackStore<T>(): RuntimeStoreAdapter<T> {
  const stack: T[] = [];
  return {
    getStore(): T | undefined {
      return stack.length > 0 ? stack[stack.length - 1] : undefined;
    },
    run<R>(store: T, callback: () => R): R {
      stack.push(store);
      try {
        return callback();
      } finally {
        stack.pop();
      }
    },
  };
}

function getOrCreateRuntimeStore(): RuntimeStoreAdapter<TaskRuntimeContext> {
  const g = globalThis as Record<PropertyKey, unknown>;
  const existing = g[RUNTIME_STORE_SYMBOL] as RuntimeStoreAdapter<TaskRuntimeContext> | undefined;
  if (existing) return existing;

  // Node.js 22.3+ exposes `process.getBuiltinModule` with zero static `node:*` imports,
  // keeping `@flaretask/sdk` 100% compatible with Edge/Worker/Browser bundlers.
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  const asyncHooks = proc?.getBuiltinModule?.("node:async_hooks") as
    | { AsyncLocalStorage?: new <T>() => RuntimeStoreAdapter<T> }
    | undefined;

  const store: RuntimeStoreAdapter<TaskRuntimeContext> = asyncHooks?.AsyncLocalStorage
    ? new asyncHooks.AsyncLocalStorage<TaskRuntimeContext>()
    : createFallbackStore<TaskRuntimeContext>();

  g[RUNTIME_STORE_SYMBOL] = store;
  return store;
}

/**
 * Installs an explicit `AsyncLocalStorage`-compatible store (used by runtime hosts
 * on environments where `process.getBuiltinModule` is unavailable).
 */
export function installTaskRuntimeStore(store: RuntimeStoreAdapter<TaskRuntimeContext>): void {
  (globalThis as Record<PropertyKey, unknown>)[RUNTIME_STORE_SYMBOL] = store;
}

export function runWithTaskRuntime<R>(ctx: TaskRuntimeContext, fn: () => R): R {
  return getOrCreateRuntimeStore().run(ctx, fn);
}

export function getTaskRuntime(): TaskRuntimeContext | undefined {
  return getOrCreateRuntimeStore().getStore();
}

/**
 * Configures global defaults for `tasks.trigger()`, `runs.list()`, and `myTask.trigger()`.
 * Falls back automatically to `process.env.TASK_PLATFORM_API_URL` and `TASK_PLATFORM_API_KEY`.
 */
export function configure(config: SdkGlobalConfig): void {
  const g = globalThis as Record<PropertyKey, unknown>;
  const current = (g[GLOBAL_CONFIG_SYMBOL] as SdkGlobalConfig | undefined) ?? {};
  g[GLOBAL_CONFIG_SYMBOL] = {
    ...current,
    ...config,
  };
}

export function resetConfiguration(): void {
  const g = globalThis as Record<PropertyKey, unknown>;
  delete g[GLOBAL_CONFIG_SYMBOL];
}

export function getResolvedSdkConfig(): SdkGlobalConfig {
  const g = globalThis as Record<PropertyKey, unknown>;
  const configured = (g[GLOBAL_CONFIG_SYMBOL] as SdkGlobalConfig | undefined) ?? {};
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;

  return {
    apiUrl: configured.apiUrl ?? env?.TASK_PLATFORM_API_URL,
    apiKey: configured.apiKey ?? env?.TASK_PLATFORM_API_KEY,
    taskContentHash: configured.taskContentHash ?? env?.TASK_PLATFORM_CONTENT_HASH,
    preferredReleaseId: configured.preferredReleaseId ?? env?.TASK_PLATFORM_RELEASE_ID,
    defaultReleaseMode: configured.defaultReleaseMode,
    fetchImpl: configured.fetchImpl,
  };
}
