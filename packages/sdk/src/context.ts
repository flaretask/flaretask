export interface TaskLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface UploadedArtifact {
  id: string;
  r2Key: string;
  sha256: string;
  sizeBytes: number;
  contentType: string;
}

export interface TaskArtifacts {
  /**
   * Requests a short-lived, attempt-scoped R2 presigned upload URL from SchedulerDO
   * (validating the active lease) and uploads the payload directly.
   */
  upload(
    name: string,
    data: Uint8Array | Buffer | string,
    options?: { contentType?: string }
  ): Promise<UploadedArtifact>;
}

export interface TaskSteps {
  /**
   * Durable checkpointed step stored in SchedulerDO SQLite (or R2 if > 64 KiB).
   * On retry after crash/disconnect, previously committed steps replay from cache.
   */
  run<T>(stepKey: string, fn: () => Promise<T>): Promise<T>;
}

export interface TaskContext {
  readonly runId: string;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly maxAttempts: number;
  readonly releaseId: string;
  /** Stable across retries — pass this to Stripe/Resend/etc. for downstream idempotency. */
  readonly idempotencyKey: string;
  readonly parentRunId?: string;
  /** Fires on cancel or timeout before hard SIGKILL grace period expires. */
  readonly signal: AbortSignal;
  readonly logger: TaskLogger;
  readonly artifacts: TaskArtifacts;
  readonly step: TaskSteps;
}
