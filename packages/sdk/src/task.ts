import {
  parseDurationSec,
  TaskManifestEntrySchema,
  type DurationInput,
  type MachinePreset,
  type RetryPolicy,
  type RuntimeProfile,
  type ScheduleCircuitBreaker,
  type TaskRuntimeOption,
} from "@flaretask/protocol";
import {
  triggerAndWaitTaskById,
  triggerTaskById,
  type TaskRunResult,
  type TaskTypeCarrier,
  type TriggerAndWaitOptions,
  type TriggerHandle,
  type TriggerOptions,
} from "./client.js";
import type { TaskRetryDefaults } from "./config.js";
import type { TaskContext } from "./context.js";

export interface ConcurrencyConfig<TInput> {
  key: (input: TInput) => string;
  limit: number;
}

export interface TaskQueueOptions {
  name: string;
  concurrencyLimit?: number;
}

export interface TaskQueue {
  readonly __kind: "task_platform_queue";
  readonly name: string;
  readonly concurrencyLimit?: number;
}

/**
 * Declares a named concurrency queue shared across one or more tasks.
 *
 * ```ts
 * export const screenshotsQueue = queue({ name: "screenshots", concurrencyLimit: 1 });
 * ```
 */
export function queue(options: TaskQueueOptions): TaskQueue {
  if (!options.name || !/^[a-zA-Z0-9._:-]+$/.test(options.name)) {
    throw new Error(
      `Invalid queue name "${options.name}". Use alphanumeric, '.', '_', ':', or '-'.`
    );
  }
  TaskManifestEntrySchema.shape.queueName.parse(options.name);
  TaskManifestEntrySchema.shape.queueConcurrencyLimit.parse(options.concurrencyLimit);
  return {
    __kind: "task_platform_queue",
    name: options.name,
    concurrencyLimit: options.concurrencyLimit,
  };
}

export interface CatchErrorResult {
  /** Set true to stop retrying immediately and invoke `onFailure`. */
  skipRetrying?: boolean;
  /** Optional explicit timestamp for the next retry attempt. */
  retryAt?: Date;
}

export interface TaskLifecycleHooks<TParsedInput, TOutput> {
  onStartAttempt?: (params: { payload: TParsedInput; ctx: TaskContext }) => Promise<void> | void;
  onSuccess?: (params: {
    payload: TParsedInput;
    output: TOutput;
    ctx: TaskContext;
  }) => Promise<void> | void;
  onFailure?: (params: {
    payload: TParsedInput;
    error: unknown;
    ctx: TaskContext;
  }) => Promise<void> | void;
  catchError?: (params: {
    payload: TParsedInput;
    error: unknown;
    ctx: TaskContext;
  }) => Promise<CatchErrorResult | void> | CatchErrorResult | void;
}

export interface TaskDefinitionOptions<TInput, TOutput>
  extends TaskLifecycleHooks<TInput, TOutput> {
  id: string;
  runtime?: TaskRuntimeOption;
  machine?: MachinePreset;
  /** `"cloudflare"` (default managed pool) or `"self-hosted:<poolId>"` */
  pool?: string;
  queue?: TaskQueue;
  requiredCaps?: string[];
  /** Maximum duration in seconds or human string (e.g. `"30m"`, `"3d"`). */
  maxDuration?: DurationInput;
  /** Legacy alias for `maxDuration` in seconds. */
  timeoutSec?: number;
  leaseDurationSec?: number;
  concurrency?: ConcurrencyConfig<TInput>;
  /** Set `maxAttempts: 1` for at-most-once expensive/non-idempotent GPU or AI tasks. */
  retry?: TaskRetryDefaults;
  run: (input: TInput, ctx: TaskContext) => Promise<TOutput>;
}

// Zod 3 and 4 share these type markers and parser methods. A structural
// constraint also works when the application has its own copy of Zod.
export interface TaskSchema<TInput = unknown, TParsedInput = unknown> {
  readonly _input: TInput;
  readonly _output: TParsedInput;
  parse(value: unknown): TParsedInput;
  safeParse(value: unknown):
    | { success: true; data: TParsedInput }
    | { success: false; error: { message: string } };
}

export interface SchemaTaskDefinitionOptions<TSchema extends TaskSchema, TOutput>
  extends TaskLifecycleHooks<TSchema["_output"], TOutput> {
  id: string;
  schema: TSchema;
  runtime?: TaskRuntimeOption;
  machine?: MachinePreset;
  pool?: string;
  queue?: TaskQueue;
  requiredCaps?: string[];
  maxDuration?: DurationInput;
  timeoutSec?: number;
  leaseDurationSec?: number;
  concurrency?: ConcurrencyConfig<TSchema["_output"]>;
  retry?: TaskRetryDefaults;
  run: (input: TSchema["_output"], ctx: TaskContext) => Promise<TOutput>;
}

export interface TaskExplicitOverrides {
  readonly runtime?: TaskRuntimeOption;
  readonly machine?: MachinePreset;
  readonly pool?: string;
  readonly timeoutSec?: number;
  readonly retry?: TaskRetryDefaults;
}

export interface DefinedTask<TInput = unknown, TOutput = unknown, TParsedInput = TInput>
  extends TaskTypeCarrier<TInput, TOutput> {
  readonly __kind: "task_platform_task";
  readonly __explicit?: TaskExplicitOverrides;
  readonly id: string;
  readonly runtime: TaskRuntimeOption;
  readonly machine: MachinePreset;
  readonly pool: string;
  readonly queue?: TaskQueue;
  readonly requiredCaps: string[];
  readonly timeoutSec: number;
  readonly leaseDurationSec: number;
  readonly concurrency?: ConcurrencyConfig<TParsedInput>;
  readonly retry: RetryPolicy;
  readonly schema?: TaskSchema<TInput, TParsedInput>;
  readonly onStartAttempt?: TaskLifecycleHooks<TParsedInput, TOutput>["onStartAttempt"];
  readonly onSuccess?: TaskLifecycleHooks<TParsedInput, TOutput>["onSuccess"];
  readonly onFailure?: TaskLifecycleHooks<TParsedInput, TOutput>["onFailure"];
  readonly catchError?: TaskLifecycleHooks<TParsedInput, TOutput>["catchError"];
  readonly run: (input: TParsedInput, ctx: TaskContext) => Promise<TOutput>;

  /** Enqueues a new run of this task (automatically links `parentRunId` inside another task). */
  trigger(payload: TInput, options?: TriggerOptions): Promise<TriggerHandle>;
  /** Enqueues a run of this task and awaits its terminal result (`{ ok: true, output } | { ok: false, error }`). */
  triggerAndWait(
    payload: TInput,
    options?: TriggerAndWaitOptions
  ): Promise<TaskRunResult<TOutput>>;
}

export type AnyDefinedTask = DefinedTask<any, any, any>;

function normalizeRetryPolicy(retry?: TaskRetryDefaults): RetryPolicy {
  const initialDelayMs = retry?.initialDelayMs ?? retry?.minTimeoutInMs ?? 2_000;
  const maxDelayMs = Math.max(
    initialDelayMs,
    retry?.maxDelayMs ?? retry?.maxTimeoutInMs ?? 120_000
  );
  return {
    maxAttempts: retry?.maxAttempts ?? 3,
    backoff: retry?.backoff ?? "exponential",
    factor: retry?.factor ?? 2,
    initialDelayMs,
    maxDelayMs,
    randomize: retry?.randomize ?? true,
    disconnectGraceSec: retry?.disconnectGraceSec ?? 30,
  };
}

function resolveTimeoutSec(maxDuration?: DurationInput, timeoutSec?: number): number {
  if (maxDuration !== undefined) return parseDurationSec(maxDuration);
  return timeoutSec ?? 300;
}

function validateTaskId(id: string): void {
  TaskManifestEntrySchema.shape.id.parse(id);
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    throw new Error(`Invalid task id "${id}". Use alphanumeric, '.', '_', or '-'.`);
  }
}

export function task<TInput = unknown, TOutput = unknown>(
  options: TaskDefinitionOptions<TInput, TOutput>
): DefinedTask<TInput, TOutput, TInput> {
  validateTaskId(options.id);
  const explicitTimeout =
    options.maxDuration !== undefined || options.timeoutSec !== undefined
      ? TaskManifestEntrySchema.shape.timeoutSec.parse(resolveTimeoutSec(options.maxDuration, options.timeoutSec))
      : undefined;

  const defaultMachine: MachinePreset =
    options.machine ?? (options.pool === "worker" || options.runtime === "worker" ? "io" : "basic");
  const defaultRuntime: TaskRuntimeOption =
    options.runtime ?? (options.pool === "worker" ? "worker" : "node22-slim");
  const defined: DefinedTask<TInput, TOutput, TInput> = {
    __kind: "task_platform_task",
    __explicit: {
      ...(options.runtime !== undefined
        ? { runtime: options.runtime }
        : options.pool === "worker"
          ? { runtime: "worker" }
          : {}),
      ...(options.machine !== undefined
        ? { machine: options.machine }
        : options.pool === "worker" || options.runtime === "worker"
          ? { machine: "io" }
          : {}),
      ...(options.pool !== undefined ? { pool: options.pool } : {}),
      ...(explicitTimeout !== undefined ? { timeoutSec: explicitTimeout } : {}),
      ...(options.retry !== undefined ? { retry: options.retry } : {}),
    },
    id: options.id,
    runtime: defaultRuntime,
    machine: defaultMachine,
    pool: options.pool ?? "cloudflare",
    queue: options.queue,
    requiredCaps: options.requiredCaps ?? [],
    timeoutSec: explicitTimeout ?? TaskManifestEntrySchema.shape.timeoutSec.parse(resolveTimeoutSec(options.maxDuration, options.timeoutSec)),
    leaseDurationSec: TaskManifestEntrySchema.shape.leaseDurationSec.parse(options.leaseDurationSec),
    concurrency: options.concurrency,
    retry: TaskManifestEntrySchema.shape.retry.parse(normalizeRetryPolicy(options.retry)),
    onStartAttempt: options.onStartAttempt,
    onSuccess: options.onSuccess,
    onFailure: options.onFailure,
    catchError: options.catchError,
    run: options.run,
    trigger(payload, triggerOptions) {
      const derivedKey = triggerOptions?.concurrencyKey ?? options.concurrency?.key(payload);
      return triggerTaskById<DefinedTask<TInput, TOutput, TInput>>(
        options.id,
        payload,
        derivedKey !== undefined ? { ...triggerOptions, concurrencyKey: derivedKey } : triggerOptions
      );
    },
    triggerAndWait(payload, triggerOptions) {
      const derivedKey = triggerOptions?.concurrencyKey ?? options.concurrency?.key(payload);
      return triggerAndWaitTaskById<DefinedTask<TInput, TOutput, TInput>>(
        options.id,
        payload,
        derivedKey !== undefined ? { ...triggerOptions, concurrencyKey: derivedKey } : triggerOptions
      );
    },
  };

  return defined;
}

/**
 * Defines a task with runtime Zod payload validation.
 * Invalid payloads fail immediately (`SCHEMA_VALIDATION_ERROR`, non-retryable).
 */
export function schemaTask<TSchema extends TaskSchema, TOutput = unknown>(
  options: SchemaTaskDefinitionOptions<TSchema, TOutput>
): { readonly schema: TSchema } & DefinedTask<TSchema["_input"], TOutput, TSchema["_output"]> {
  validateTaskId(options.id);
  const explicitTimeout =
    options.maxDuration !== undefined || options.timeoutSec !== undefined
      ? TaskManifestEntrySchema.shape.timeoutSec.parse(resolveTimeoutSec(options.maxDuration, options.timeoutSec))
      : undefined;

  const defaultSchemaMachine: MachinePreset =
    options.machine ?? (options.pool === "worker" || options.runtime === "worker" ? "io" : "basic");
  const defaultSchemaRuntime: TaskRuntimeOption =
    options.runtime ?? (options.pool === "worker" ? "worker" : "node22-slim");
  type Definition = DefinedTask<TSchema["_input"], TOutput, TSchema["_output"]>;
  const defined: { readonly schema: TSchema } & Definition = {
    __kind: "task_platform_task",
    __explicit: {
      ...(options.runtime !== undefined
        ? { runtime: options.runtime }
        : options.pool === "worker"
          ? { runtime: "worker" }
          : {}),
      ...(options.machine !== undefined
        ? { machine: options.machine }
        : options.pool === "worker" || options.runtime === "worker"
          ? { machine: "io" }
          : {}),
      ...(options.pool !== undefined ? { pool: options.pool } : {}),
      ...(explicitTimeout !== undefined ? { timeoutSec: explicitTimeout } : {}),
      ...(options.retry !== undefined ? { retry: options.retry } : {}),
    },
    id: options.id,
    runtime: defaultSchemaRuntime,
    machine: defaultSchemaMachine,
    pool: options.pool ?? "cloudflare",
    queue: options.queue,
    requiredCaps: options.requiredCaps ?? [],
    timeoutSec: explicitTimeout ?? TaskManifestEntrySchema.shape.timeoutSec.parse(resolveTimeoutSec(options.maxDuration, options.timeoutSec)),
    leaseDurationSec: TaskManifestEntrySchema.shape.leaseDurationSec.parse(options.leaseDurationSec),
    concurrency: options.concurrency,
    retry: TaskManifestEntrySchema.shape.retry.parse(normalizeRetryPolicy(options.retry)),
    schema: options.schema,
    onStartAttempt: options.onStartAttempt,
    onSuccess: options.onSuccess,
    onFailure: options.onFailure,
    catchError: options.catchError,
    run: options.run,
    trigger(payload, triggerOptions) {
      const derivedKey = triggerOptions?.concurrencyKey ??
        options.concurrency?.key(options.schema ? options.schema.parse(payload) : payload);
      return triggerTaskById<Definition>(
        options.id,
        payload,
        derivedKey !== undefined ? { ...triggerOptions, concurrencyKey: derivedKey } : triggerOptions
      );
    },
    triggerAndWait(payload, triggerOptions) {
      const derivedKey = triggerOptions?.concurrencyKey ??
        options.concurrency?.key(options.schema ? options.schema.parse(payload) : payload);
      return triggerAndWaitTaskById<Definition>(
        options.id,
        payload,
        derivedKey !== undefined ? { ...triggerOptions, concurrencyKey: derivedKey } : triggerOptions
      );
    },
  };

  return defined;
}

export interface ScheduledTaskPayload {
  /** ISO-8601 scheduled fire timestamp. */
  scheduledAt: string;
  /** `Date` object parsed from `scheduledAt` (convenience alias). */
  timestamp: Date;
  timezone: string;
  scheduleId?: string;
}

export type CronConfig =
  | string
  | {
      pattern: string;
      /** IANA timezone name, e.g. `"Asia/Shanghai"`, `"America/New_York"`, `"UTC"`. */
      timezone?: string;
      /** Optional environment allow-list (e.g. `["production"]` or `["PRODUCTION"]`). */
      environments?: string[];
    };

export interface ScheduledTaskOptions<TOutput>
  extends Omit<TaskDefinitionOptions<ScheduledTaskPayload, TOutput>, "concurrency"> {
  cron: CronConfig;
  /** IANA timezone (used when `cron` is a plain string). Defaults to `"UTC"`. */
  timezone?: string;
  /** Optional environment allow-list (e.g. `["production"]`). */
  environments?: string[];
  /** Auto-pause this schedule after N consecutive terminal failures. */
  circuitBreaker?: ScheduleCircuitBreaker;
}

export interface DefinedScheduledTask<TOutput = unknown>
  extends DefinedTask<ScheduledTaskPayload, TOutput, ScheduledTaskPayload> {
  readonly schedule: {
    readonly cron: string;
    readonly timezone: string;
    readonly environments?: string[];
    readonly circuitBreaker?: ScheduleCircuitBreaker;
  };
}

export const schedules = {
  task<TOutput = unknown>(options: ScheduledTaskOptions<TOutput>): DefinedScheduledTask<TOutput> {
    const cronExpr = typeof options.cron === "string" ? options.cron : options.cron.pattern;
    const timezone =
      (typeof options.cron === "string" ? options.timezone : options.cron.timezone) ??
      options.timezone ??
      "UTC";
    const environments =
      (typeof options.cron === "string" ? options.environments : options.cron.environments ?? options.environments);

    const base = task<ScheduledTaskPayload, TOutput>({
      ...options,
      run: async (rawInput, ctx) => {
        const scheduledAt = rawInput?.scheduledAt ?? new Date().toISOString();
        const normalized: ScheduledTaskPayload = {
          scheduledAt,
          timestamp: rawInput?.timestamp instanceof Date ? rawInput.timestamp : new Date(scheduledAt),
          timezone: rawInput?.timezone ?? timezone,
          scheduleId: rawInput?.scheduleId,
        };
        return options.run(normalized, ctx);
      },
    });

    return {
      ...base,
      schedule: {
        cron: cronExpr,
        timezone,
        ...(environments && environments.length > 0 ? { environments } : {}),
        ...(options.circuitBreaker ? { circuitBreaker: options.circuitBreaker } : {}),
      },
    };
  },
};
