import {
  INLINE_PAYLOAD_LIMIT_BYTES,
  RunDetailSchema,
  RunIdSchema,
  RunStatusSchema,
  TriggerTaskRequestSchema,
  TriggerTaskResponseSchema,
  WorkflowEventRequestSchema,
  WorkflowEventResponseSchema,
  parseDurationSec,
  resolveDelayToEpochMs,
  type DelayInput,
  type DurationInput,
  type PayloadRef,
  type ReleaseMode,
  type RunDetail,
  type RunStatus,
  type StructuredTaskError,
  type TriggerTaskRequest,
  type TriggerTaskResponse,
  type WorkflowEventResponse,
} from "@flaretask/protocol";
import { z } from "zod";
import { AbortTaskRunError, TaskApiError } from "./errors.js";
import { getResolvedSdkConfig, getTaskRuntime } from "./runtime-context.js";
import { wait } from "./utils.js";

/** Marker shape shared by `DefinedTask` and `DefinedScheduledTask` for type-only inference. */
export interface TaskTypeCarrier<TInput = unknown, TOutput = unknown> {
  readonly __kind: "task_platform_task";
  readonly __payloadType?: TInput;
  readonly __outputType?: TOutput;
}

export type TaskPayload<T> = T extends TaskTypeCarrier<infer P, unknown> ? P : unknown;
export type TaskOutput<T> = T extends TaskTypeCarrier<unknown, infer O> ? O : unknown;

/**
 * Supports BOTH:
 * - Type-only task reference: `tasks.trigger<typeof myTask>("my-task", payload)`
 * - Direct payload type: `client.trigger<MyPayload>("my-task", payload)`
 */
export type InferTriggerPayload<T> = T extends TaskTypeCarrier<infer P, unknown> ? P : T;
export type InferTriggerOutput<T> = T extends TaskTypeCarrier<unknown, infer O> ? O : unknown;

export interface TasksClientOptions {
  apiUrl: string;
  apiKey: string;
  /** Injected at build time by CLI/plugin from `taskContentHash` (avoids raw commit churn). */
  taskContentHash?: string;
  preferredReleaseId?: string;
  defaultReleaseMode?: ReleaseMode;
  fetchImpl?: typeof fetch;
}

export interface TriggerOptions {
  idempotencyKey?: string;
  /** Human duration (`"2m"`, `"24h"`, `"30d"`) or seconds. Defaults to 7 days. */
  idempotencyKeyTTL?: DurationInput;
  /** Explicit idempotency TTL in seconds (alternative to `idempotencyKeyTTL`). */
  idempotencyKeyTtlSec?: number;
  /** Relative duration (`"25s"`, `"24h"`, `"3d"`, seconds) or absolute `Date` / ISO timestamp. */
  delay?: DelayInput;
  /** Legacy numeric delay in seconds (alternative to `delay`). */
  delaySec?: number;
  /** Explicit scheduled execution timestamp. */
  runAt?: string | Date;
  concurrencyKey?: string;
  /** Override the task's default named queue. */
  queue?: string | { readonly name: string };
  /** Searchable tags attached to this run (max 16). */
  tags?: string[];
  parentRunId?: string;
  releaseMode?: ReleaseMode;
  releaseWaitTimeoutSec?: number;
  poolOverride?: string;
  /** Issue a run-scoped read-only JWT safe to pass to browser clients (prevents IDOR). */
  issuePublicReadToken?: { ttlSec?: number };
}

export interface TriggerAndWaitOptions extends TriggerOptions {
  /** Per-request server long-poll timeout in seconds (1–30, default 20). */
  pollTimeoutSec?: number;
  /** Maximum total wall-clock wait time in milliseconds before throwing a timeout error. */
  maxWaitMs?: number;
  signal?: AbortSignal;
}

/** Omit input to reuse the source payload. A new run can repeat external effects. */
export interface ReplayOptions {
  input?: unknown;
  /** "latest" selects the current default release. */
  releaseMode?: "original" | "latest";
}

export interface TriggerHandle extends TriggerTaskResponse {
  /** Ergonomic alias of `runId`. */
  id: string;
}

export interface SendEventOptions {
  /** Stable ID of this delivery, e.g. your webhook provider's event ID. */
  idempotencyKey: string;
  /** Target exactly the pending wait returned by runs.retrieve(runId).waitingFor?.key. */
  waitKey?: string;
}

export type TaskRunResult<TOutput = unknown> =
  | {
      ok: true;
      id: string;
      runId: string;
      output: TOutput;
    }
  | {
      ok: false;
      id: string;
      runId: string;
      error: StructuredTaskError;
    };

export type RunStatusFilter =
  | RunStatus
  | "DELAYED"
  | "QUEUED"
  | "WAITING"
  | "EXECUTING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELED"
  | "CANCELLED";

export interface RunListOptions {
  status?: RunStatusFilter | RunStatusFilter[];
  taskId?: string;
  tag?: string;
  /** Maximum total runs to retrieve (or page size when awaited directly). */
  limit?: number;
  /** Number of runs fetched per API page (default 50, max 200). */
  pageSize?: number;
  cursor?: string;
}

export interface RunListItem {
  id: string;
  runId: string;
  projectId: string;
  environment: string;
  taskId: string;
  /** Ergonomic alias of `taskId`. */
  taskIdentifier: string;
  releaseId: string;
  status: RunStatus;
  pool: string;
  queueName: string | null;
  tags: string[];
  createdAt: Date;
  updatedAt: Date;
  delayedUntil: Date | null;
  scheduledForMs: number | null;
  errorCode: string | null;
}

export interface RunListPage {
  data: RunListItem[];
  nextCursor: string | null;
}

export interface RunListCursor extends AsyncIterable<RunListItem>, PromiseLike<RunListPage> {
  nextPage(): Promise<RunListPage>;
}

const STATUS_FILTER_ALIASES: Record<string, RunStatus> = {
  DELAYED: "scheduled",
  QUEUED: "queued",
  WAITING: "waiting",
  EXECUTING: "running",
  COMPLETED: "succeeded",
  FAILED: "failed",
  CANCELED: "cancelled",
  CANCELLED: "cancelled",
};

function normalizeStatusFilter(status: RunStatusFilter): RunStatus {
  return STATUS_FILTER_ALIASES[status] ?? (status as RunStatus);
}

function buildTriggerRequestBody(
  taskId: string,
  input: unknown,
  options: TriggerOptions,
  defaults?: {
    preferredReleaseId?: string;
    taskContentHash?: string;
    defaultReleaseMode?: ReleaseMode;
  }
): { payload: TriggerTaskRequest; byteLength: number } {
  const serialized = JSON.stringify(input ?? null);
  const byteLength = new TextEncoder().encode(serialized).byteLength;

  let idempotencyKeyTtlSec = options.idempotencyKeyTtlSec;
  if (idempotencyKeyTtlSec === undefined && options.idempotencyKeyTTL !== undefined) {
    idempotencyKeyTtlSec = parseDurationSec(options.idempotencyKeyTTL);
  }

  let delayField: number | string | undefined;
  let runAtField = options.runAt instanceof Date ? options.runAt.toISOString() : options.runAt;

  if (options.delay !== undefined) {
    if (options.delay instanceof Date) {
      runAtField = options.delay.toISOString();
    } else if (typeof options.delay === "number" || typeof options.delay === "string") {
      // Validate early on client side for crisp error messages
      resolveDelayToEpochMs(options.delay);
      delayField = options.delay;
    }
  }

  const queueOverride =
    typeof options.queue === "string" ? options.queue : options.queue?.name;

  const payload: TriggerTaskRequest = {
    taskId,
    input,
    idempotencyKey: options.idempotencyKey,
    idempotencyKeyTtlSec,
    delay: delayField,
    delaySec: options.delaySec,
    runAt: runAtField,
    concurrencyKey: options.concurrencyKey,
    queueOverride,
    tags: options.tags,
    parentRunId: options.parentRunId,
    preferredReleaseId: defaults?.preferredReleaseId,
    taskContentHash: defaults?.taskContentHash,
    releaseMode: options.releaseMode ?? defaults?.defaultReleaseMode ?? "strict-with-grace",
    releaseWaitTimeoutSec: options.releaseWaitTimeoutSec ?? 120,
    poolOverride: options.poolOverride,
    issuePublicReadToken: options.issuePublicReadToken
      ? { ttlSec: options.issuePublicReadToken.ttlSec ?? 900 }
      : undefined,
  };

  return { payload: TriggerTaskRequestSchema.parse(payload), byteLength };
}

async function hydratePayloadRef<T>(
  ref: PayloadRef | null | undefined,
  fetchImpl: typeof fetch,
  signal?: AbortSignal
): Promise<T> {
  if (!ref) return undefined as T;
  if (ref.kind === "inline") return ref.json as T;
  if (!ref.presignedGetUrl) {
    throw new Error(`R2 payload "${ref.r2Key}" has no presignedGetUrl`);
  }
  const res = await fetchImpl(ref.presignedGetUrl, { signal });
  if (!res.ok) {
    throw new TaskApiError("Failed to fetch R2 output", res.status, await res.text());
  }
  const rawBytes = new Uint8Array(await res.arrayBuffer());
  if (ref.sha256 && globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", rawBytes);
    const actualHex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    if (actualHex !== ref.sha256.toLowerCase()) {
      throw new Error(`R2 output SHA-256 mismatch for "${ref.r2Key}"`);
    }
  }
  return JSON.parse(new TextDecoder().decode(rawBytes)) as T;
}

function isTerminalStatus(status: RunStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function requireRunId<T extends { runId: string }>(detail: T, runId: string): T {
  if (detail.runId !== runId) throw new Error(`Response runId does not match ${runId}`);
  return detail;
}

type WaitOptions = Pick<TriggerAndWaitOptions, "signal" | "maxWaitMs" | "pollTimeoutSec">;

function checkWaitOptions({ signal, maxWaitMs, pollTimeoutSec }: WaitOptions) {
  signal?.throwIfAborted();
  if (maxWaitMs !== undefined && (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0)) {
    throw new RangeError("maxWaitMs must be a nonnegative integer");
  }
  if (pollTimeoutSec !== undefined && !Number.isFinite(pollTimeoutSec)) {
    throw new RangeError("pollTimeoutSec must be finite");
  }
}

function guardBlockingTrigger(): void {
  if (getTaskRuntime()?.workflowResumes) {
    throw new AbortTaskRunError(
      "Use await ctx.run(child, input) inside workflow() to release the execution slot while waiting.",
      { code: "WORKFLOW_BLOCKING_WAIT" }
    );
  }
}

interface WaitRequest extends WaitOptions {
  url: string;
  authHeader: string;
  runId: string;
  fetchImpl: typeof fetch;
}

async function waitForRunEndpoint<TOutput>(params: WaitRequest): Promise<TaskRunResult<TOutput>> {
  checkWaitOptions(params);
  const { maxWaitMs, runId } = params;
  if (maxWaitMs === undefined) return pollRun<TOutput>(params);

  const timedOut = new Error(`Timed out after ${maxWaitMs}ms waiting for run ${runId}`);
  if (maxWaitMs === 0) throw timedOut;
  const deadline = new AbortController();
  const signal = params.signal
    ? AbortSignal.any([params.signal, deadline.signal])
    : deadline.signal;
  // Bound response body reads and output downloads too, even with a custom fetch
  // that ignores AbortSignal. Only the local wait is stopped, never the run.
  const timeout = wait.for({ ms: maxWaitMs, signal }).then(() => {
    deadline.abort(timedOut);
    throw timedOut;
  });
  try {
    return await Promise.race([pollRun<TOutput>({ ...params, signal }), timeout]);
  } finally {
    deadline.abort();
  }
}

async function pollRun<TOutput>(params: WaitRequest): Promise<TaskRunResult<TOutput>> {
  const pollTimeoutSec = Math.min(30, Math.max(1, params.pollTimeoutSec ?? 20));
  while (true) {
    params.signal?.throwIfAborted();
    const sep = params.url.includes("?") ? "&" : "?";
    const waitUrl = `${params.url}${sep}timeoutSec=${pollTimeoutSec}`;
    const res = await params.fetchImpl(waitUrl, {
      headers: {
        authorization: params.authHeader,
      },
      signal: params.signal,
    });

    if (!res.ok) {
      throw new TaskApiError(`Wait for run ${params.runId} failed`, res.status, await res.text());
    }

    const detail = requireRunId(RunDetailSchema.parse(await res.json()), params.runId);
    params.signal?.throwIfAborted();
    if (isTerminalStatus(detail.status)) {
      if (detail.status === "succeeded") {
        const output = await hydratePayloadRef<TOutput>(detail.output, params.fetchImpl, params.signal);
        return {
          ok: true,
          id: detail.runId,
          runId: detail.runId,
          output,
        };
      }
      return {
        ok: false,
        id: detail.runId,
        runId: detail.runId,
        error: detail.error ?? {
          code: detail.status === "cancelled" ? "RUN_CANCELLED" : "TASK_FAILED",
          message: `Run ${detail.runId} finished with status "${detail.status}"`,
          retryable: false,
        },
      };
    }
  }
}

const RawRunListRowSchema = z.object({
  run_id: RunIdSchema,
  project_id: z.string(),
  environment: z.string(),
  task_id: z.string(),
  release_id: z.string(),
  status: RunStatusSchema,
  pool: z.string(),
  queue_name: z.string().nullish(),
  tags: z.array(z.string()).optional(),
  tags_json: z.string().nullish(),
  created_at_ms: z.number().int(),
  updated_at_ms: z.number().int(),
  scheduled_for_ms: z.number().int().nullish(),
  error_code: z.string().nullish(),
});
type RawRunListRow = z.infer<typeof RawRunListRowSchema>;
const RunListResponseSchema = z.object({
  runs: z.array(RawRunListRowSchema),
  nextCursor: z.string().min(1).nullish(),
});
const CancelResponseSchema = RunDetailSchema.pick({ runId: true, status: true }).passthrough();

function mapRawRunRow(row: RawRunListRow): RunListItem {
  let tags: string[] = [];
  if (Array.isArray(row.tags)) {
    tags = row.tags;
  } else if (typeof row.tags_json === "string" && row.tags_json.length > 0) {
    try {
      const parsed = JSON.parse(row.tags_json);
      if (Array.isArray(parsed)) tags = parsed.filter((v): v is string => typeof v === "string");
    } catch {
      tags = [];
    }
  }

  const scheduledForMs =
    typeof row.scheduled_for_ms === "number" && Number.isFinite(row.scheduled_for_ms)
      ? row.scheduled_for_ms
      : null;

  return {
    id: row.run_id,
    runId: row.run_id,
    projectId: row.project_id,
    environment: row.environment,
    taskId: row.task_id,
    taskIdentifier: row.task_id,
    releaseId: row.release_id,
    status: row.status,
    pool: row.pool,
    queueName: row.queue_name ?? null,
    tags,
    createdAt: new Date(row.created_at_ms),
    updatedAt: new Date(row.updated_at_ms),
    delayedUntil: scheduledForMs !== null ? new Date(scheduledForMs) : null,
    scheduledForMs,
    errorCode: row.error_code ?? null,
  };
}

export class TasksClient {
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly taskContentHash?: string;
  private readonly preferredReleaseId?: string;
  private readonly defaultReleaseMode: ReleaseMode;
  private readonly fetchImpl: typeof fetch;

  constructor(options: TasksClientOptions) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.taskContentHash = options.taskContentHash;
    this.preferredReleaseId = options.preferredReleaseId;
    this.defaultReleaseMode = options.defaultReleaseMode ?? "strict-with-grace";
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async trigger<T = unknown>(
    taskId: string,
    input: InferTriggerPayload<T>,
    options: TriggerOptions = {}
  ): Promise<TriggerHandle> {
    const { payload, byteLength } = buildTriggerRequestBody(taskId, input, options, {
      preferredReleaseId: this.preferredReleaseId,
      taskContentHash: this.taskContentHash,
      defaultReleaseMode: this.defaultReleaseMode,
    });

    const res = await this.fetchImpl(`${this.apiUrl}/v1/runs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
        "x-payload-bytes": String(byteLength),
        ...(byteLength > INLINE_PAYLOAD_LIMIT_BYTES
          ? { "x-claim-check-hint": "offload-r2" }
          : {}),
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new TaskApiError("Trigger failed", res.status, await res.text());
    }

    const parsed = TriggerTaskResponseSchema.parse(await res.json());
    return {
      ...parsed,
      id: parsed.runId,
    };
  }

  async triggerAndWait<T = unknown>(
    taskId: string,
    input: InferTriggerPayload<T>,
    options: TriggerAndWaitOptions = {}
  ): Promise<TaskRunResult<InferTriggerOutput<T>>> {
    guardBlockingTrigger();
    checkWaitOptions(options);
    const handle = await this.trigger<T>(taskId, input, options);
    return this.waitForRun<InferTriggerOutput<T>>(handle.runId, {
      pollTimeoutSec: options.pollTimeoutSec,
      maxWaitMs: options.maxWaitMs,
      signal: options.signal,
    });
  }

  async waitForRun<TOutput = unknown>(
    runId: string,
    options?: { pollTimeoutSec?: number; maxWaitMs?: number; signal?: AbortSignal }
  ): Promise<TaskRunResult<TOutput>> {
    return waitForRunEndpoint<TOutput>({
      url: `${this.apiUrl}/v1/runs/${encodeURIComponent(runId)}/wait`,
      authHeader: `Bearer ${this.apiKey}`,
      runId,
      fetchImpl: this.fetchImpl,
      pollTimeoutSec: options?.pollTimeoutSec,
      maxWaitMs: options?.maxWaitMs,
      signal: options?.signal,
    });
  }

  async getRun(runId: string, options?: { publicAccessToken?: string }): Promise<RunDetail> {
    const token = options?.publicAccessToken ?? this.apiKey;
    const res = await this.fetchImpl(`${this.apiUrl}/v1/runs/${encodeURIComponent(runId)}`, {
      headers: {
        authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) {
      throw new TaskApiError("Get run failed", res.status, await res.text());
    }
    return requireRunId(RunDetailSchema.parse(await res.json()), runId);
  }

  async retrieveRun(runId: string, options?: { publicAccessToken?: string }): Promise<RunDetail> {
    return this.getRun(runId, options);
  }

  /**
   * Retrieves a run AND transparently downloads & SHA-256-verifies outputs >128 KiB stored in R2.
   * Ideal for Next.js Server Actions / API status polling endpoints.
   */
  async retrieveOutput<TOutput = unknown>(
    runOrId: string | RunDetail,
    options?: { publicAccessToken?: string; signal?: AbortSignal }
  ): Promise<{
    run: RunDetail;
    status: RunStatus;
    output: TOutput | null;
    error: StructuredTaskError | null;
  }> {
    const run =
      typeof runOrId === "string"
        ? await this.getRun(runOrId, { publicAccessToken: options?.publicAccessToken })
        : runOrId;
    const output =
      run.status === "succeeded" && run.output
        ? await hydratePayloadRef<TOutput>(run.output, this.fetchImpl, options?.signal)
        : null;
    return {
      run,
      status: run.status,
      output,
      error: run.error ?? null,
    };
  }

  /** Deliver a JSON payload to a workflow. Use the same key on retries. */
  async sendEvent(
    runId: string,
    name: string,
    data: unknown,
    options: SendEventOptions
  ): Promise<WorkflowEventResponse> {
    RunIdSchema.parse(runId);
    const event = WorkflowEventRequestSchema.parse({
      name, data, idempotencyKey: options?.idempotencyKey, waitKey: options?.waitKey,
    });
    if (data === undefined || typeof data === "function" || typeof data === "symbol") {
      throw new TypeError("Event data must be JSON. Use null for an empty event.");
    }
    const res = await this.fetchImpl(`${this.apiUrl}/v1/runs/${encodeURIComponent(runId)}/events`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(event),
    });
    if (!res.ok) {
      throw new TaskApiError("Send workflow event failed", res.status, await res.text());
    }
    return WorkflowEventResponseSchema.parse(await res.json());
  }

  async cancelRun(runId: string): Promise<{ runId: string; status: string }> {
    const res = await this.fetchImpl(
      `${this.apiUrl}/v1/runs/${encodeURIComponent(runId)}/cancel`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
        },
      }
    );
    if (!res.ok) {
      throw new TaskApiError("Cancel run failed", res.status, await res.text());
    }
    return requireRunId(CancelResponseSchema.parse(await res.json()), runId);
  }

  async replayRun(runId: string, options?: ReplayOptions): Promise<TriggerHandle> {
    const res = await this.fetchImpl(
      `${this.apiUrl}/v1/runs/${encodeURIComponent(runId)}/replay`,
      {
        method: "POST",
        ...(options ? { body: JSON.stringify(options) } : {}),
        headers: {
          ...(options ? { "content-type": "application/json" } : {}),
          authorization: `Bearer ${this.apiKey}`,
        },
      }
    );
    if (!res.ok) {
      throw new TaskApiError("Replay run failed", res.status, await res.text());
    }
    const parsed = TriggerTaskResponseSchema.parse(await res.json());
    return {
      ...parsed,
      id: parsed.runId,
    };
  }

  private async fetchRunsPage(
    options: RunListOptions,
    cursor: string | undefined,
    limit: number
  ): Promise<RunListPage> {
    const qs = new URLSearchParams();
    if (options.status !== undefined) {
      const statuses = (Array.isArray(options.status) ? options.status : [options.status]).map(
        normalizeStatusFilter
      );
      if (statuses.length > 0) qs.set("status", statuses.join(","));
    }
    if (options.taskId) qs.set("taskId", options.taskId);
    if (options.tag) qs.set("tag", options.tag);
    qs.set("limit", String(Math.min(200, Math.max(1, limit))));
    if (cursor) qs.set("cursor", cursor);

    const res = await this.fetchImpl(`${this.apiUrl}/v1/runs?${qs.toString()}`, {
      headers: {
        authorization: `Bearer ${this.apiKey}`,
      },
    });
    if (!res.ok) {
      throw new TaskApiError("List runs failed", res.status, await res.text());
    }
    const body = RunListResponseSchema.parse(await res.json());
    return {
      data: body.runs.map(mapRawRunRow),
      nextCursor: body.nextCursor ?? null,
    };
  }

  listRuns(options: RunListOptions = {}): RunListCursor {
    for (const key of ["limit", "pageSize"] as const) {
      const value = options[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
        throw new RangeError(`${key} must be a positive integer`);
      }
    }
    const self = this;
    let firstPagePromise: Promise<RunListPage> | null = null;
    const defaultPageSize = options.pageSize ?? options.limit ?? 50;

    const loadFirstPage = () => {
      if (!firstPagePromise) {
        firstPagePromise = self.fetchRunsPage(options, options.cursor, defaultPageSize);
      }
      return firstPagePromise;
    };

    return {
      nextPage: loadFirstPage,
      then<TResult1 = RunListPage, TResult2 = never>(
        onfulfilled?: ((value: RunListPage) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        return loadFirstPage().then(onfulfilled, onrejected);
      },
      async *[Symbol.asyncIterator](): AsyncIterator<RunListItem> {
        const maxTotal = options.limit;
        let yielded = 0;
        let cursor = options.cursor;
        const seen = new Set(cursor ? [cursor] : []);

        while (true) {
          const remaining = maxTotal !== undefined ? maxTotal - yielded : undefined;
          if (remaining !== undefined && remaining <= 0) return;

          const pageSize =
            remaining !== undefined
              ? Math.min(options.pageSize ?? 50, remaining)
              : (options.pageSize ?? 50);

          const page = await self.fetchRunsPage(options, cursor, pageSize);
          if (page.nextCursor && seen.has(page.nextCursor)) {
            throw new Error("List runs returned a repeated pagination cursor");
          }
          for (const item of page.data) {
            yield item;
            yielded++;
            if (maxTotal !== undefined && yielded >= maxTotal) return;
          }

          if (!page.nextCursor || page.data.length === 0) return;
          seen.add(page.nextCursor);
          cursor = page.nextCursor;
        }
      },
    };
  }
}

export function createTasksClient(options: TasksClientOptions): TasksClient {
  return new TasksClient(options);
}

function getDefaultTasksClient(): TasksClient {
  const cfg = getResolvedSdkConfig();
  if (!cfg.apiUrl || !cfg.apiKey) {
    throw new Error(
      "FlareTask SDK is not configured. Call configure({ apiUrl, apiKey }) or set TASK_PLATFORM_API_URL and TASK_PLATFORM_API_KEY."
    );
  }
  return new TasksClient({
    apiUrl: cfg.apiUrl,
    apiKey: cfg.apiKey,
    taskContentHash: cfg.taskContentHash,
    preferredReleaseId: cfg.preferredReleaseId,
    defaultReleaseMode: cfg.defaultReleaseMode,
    fetchImpl: cfg.fetchImpl,
  });
}

/**
 * Triggers a task by ID.
 * - Inside a running task attempt: uses the scoped `attemptToken` via `/v1/attempts/trigger-child`
 *   (automatically attaching `parentRunId` with zero API key exposure).
 * - Outside a task attempt (e.g. Next.js Server Action / API Route): uses the configured `TasksClient`.
 */
export async function triggerTaskById<T = unknown>(
  taskId: string,
  input: InferTriggerPayload<T>,
  options: TriggerOptions = {}
): Promise<TriggerHandle> {
  const runtime = getTaskRuntime();
  if (runtime?.attemptToken && runtime.controlPlaneUrl) {
    const fetchImpl = runtime.fetchImpl ?? globalThis.fetch;
    const { payload, byteLength } = buildTriggerRequestBody(
      taskId,
      input,
      { ...options, parentRunId: options.parentRunId ?? runtime.runId },
      runtime.workflowResumes && options.releaseMode === "strict"
        ? { preferredReleaseId: runtime.releaseId }
        : undefined
    );
    const base = runtime.controlPlaneUrl.replace(/\/+$/, "");
    const res = await fetchImpl(`${base}/v1/attempts/trigger-child`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${runtime.attemptToken}`,
        "x-payload-bytes": String(byteLength),
        ...(byteLength > INLINE_PAYLOAD_LIMIT_BYTES
          ? { "x-claim-check-hint": "offload-r2" }
          : {}),
      },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new TaskApiError("Child trigger failed", res.status, await res.text());
    }
    const parsed = TriggerTaskResponseSchema.parse(await res.json());
    return {
      ...parsed,
      id: parsed.runId,
    };
  }

  return getDefaultTasksClient().trigger<T>(taskId, input, options);
}

/** Read a child using the current attempt credential, never the project's API key. */
export async function waitForChildRun<TOutput = unknown>(
  runId: string,
  options: WaitOptions = {}
): Promise<TaskRunResult<TOutput>> {
  const runtime = getTaskRuntime();
  if (!runtime?.attemptToken || !runtime.controlPlaneUrl) {
    throw new Error("Waiting for a child requires an active FlareTask attempt.");
  }
  const base = runtime.controlPlaneUrl.replace(/\/+$/, "");
  return waitForRunEndpoint<TOutput>({
    url: `${base}/v1/attempts/child/${encodeURIComponent(runId)}/wait`,
    authHeader: `Bearer ${runtime.attemptToken}`,
    runId,
    fetchImpl: runtime.fetchImpl ?? globalThis.fetch,
    pollTimeoutSec: options.pollTimeoutSec,
    maxWaitMs: options.maxWaitMs,
    signal: options.signal ?? runtime.signal,
  });
}

/**
 * Triggers a task by ID and waits until it reaches a terminal state (`succeeded` / `failed` / `cancelled`).
 * Works both inside parent tasks (arbitrary nesting depth) and from external callers.
 */
export async function triggerAndWaitTaskById<T = unknown>(
  taskId: string,
  input: InferTriggerPayload<T>,
  options: TriggerAndWaitOptions = {}
): Promise<TaskRunResult<InferTriggerOutput<T>>> {
  guardBlockingTrigger();
  const runtime = getTaskRuntime();
  if (runtime?.attemptToken && runtime.controlPlaneUrl) {
    const signal = options.signal ?? runtime.signal;
    checkWaitOptions({ ...options, signal });
    const handle = await triggerTaskById<T>(taskId, input, options);
    return waitForChildRun<InferTriggerOutput<T>>(handle.runId, options);
  }

  return getDefaultTasksClient().triggerAndWait<T>(taskId, input, options);
}

/**
 * Top-level task triggering helper designed for zero-runtime-import Next.js Server Actions:
 *
 * ```ts
 * import { tasks } from "@flaretask/sdk";
 * import type { generateInvoice } from "@/workers/invoice";
 *
 * await tasks.trigger<typeof generateInvoice>("generate-invoice", { invoiceId: "inv_1" });
 * ```
 */
export const tasks = {
  trigger: triggerTaskById,
  triggerAndWait: triggerAndWaitTaskById,
};

/**
 * Top-level run inspection & management helper.
 */
export const runs = {
  sendEvent(runId: string, name: string, data: unknown, options: SendEventOptions): Promise<WorkflowEventResponse> {
    return getDefaultTasksClient().sendEvent(runId, name, data, options);
  },
  retrieve(runId: string, options?: { publicAccessToken?: string }): Promise<RunDetail> {
    return getDefaultTasksClient().retrieveRun(runId, options);
  },
  retrieveOutput<TOutput = unknown>(
    runOrId: string | RunDetail,
    options?: { publicAccessToken?: string; signal?: AbortSignal }
  ): Promise<{
    run: RunDetail;
    status: RunStatus;
    output: TOutput | null;
    error: StructuredTaskError | null;
  }> {
    return getDefaultTasksClient().retrieveOutput<TOutput>(runOrId, options);
  },
  cancel(runId: string): Promise<{ runId: string; status: string }> {
    return getDefaultTasksClient().cancelRun(runId);
  },
  replay(runId: string, options?: ReplayOptions): Promise<TriggerHandle> {
    return getDefaultTasksClient().replayRun(runId, options);
  },
  list(options?: RunListOptions): RunListCursor {
    return getDefaultTasksClient().listRuns(options);
  },
  wait<TOutput = unknown>(
    runId: string,
    options?: { pollTimeoutSec?: number; maxWaitMs?: number; signal?: AbortSignal }
  ): Promise<TaskRunResult<TOutput>> {
    return getDefaultTasksClient().waitForRun<TOutput>(runId, options);
  },
};
