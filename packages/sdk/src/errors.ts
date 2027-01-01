import type { StructuredTaskError } from "@flaretask/protocol";

/** Non-2xx HTTP response. The original message is retained for existing callers. */
export class TaskApiError extends Error {
  readonly body: unknown;
  readonly code?: string;

  constructor(operation: string, readonly status: number, text: string) {
    super(`${operation} (${status}): ${text}`);
    this.name = "TaskApiError";
    try {
      this.body = JSON.parse(text);
    } catch {
      this.body = text;
    }
    if (this.body && typeof this.body === "object" && "error" in this.body && typeof this.body.error === "string") {
      this.code = this.body.error;
    }
  }
}

/**
 * Throw `AbortTaskRunError` inside a task's `run()` (or `retry.onThrow()`) to
 * fail immediately without consuming remaining retry attempts.
 *
 * The runtime marks the attempt non-retryable and invokes `onFailure` right away.
 */
export class AbortTaskRunError extends Error {
  readonly __abortTaskRun = true;
  readonly retryable = false;
  readonly code: string;

  constructor(message: string, options?: { code?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AbortTaskRunError";
    this.code = options?.code ?? "ABORT_TASK_RUN";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isAbortTaskRunError(err: unknown): err is AbortTaskRunError {
  if (err instanceof AbortTaskRunError) return true;
  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>;
    return rec.__abortTaskRun === true || rec.name === "AbortTaskRunError";
  }
  return false;
}

/** Catch inside the workflow to choose what happens when an event deadline passes. */
export class WorkflowEventTimeoutError extends AbortTaskRunError {
  constructor(readonly eventName: string) {
    super(`Timed out waiting for workflow event "${eventName}".`, { code: "WORKFLOW_EVENT_TIMEOUT" });
    this.name = "WorkflowEventTimeoutError";
  }
}

/** The child already applied its own retry policy before reaching this terminal state. */
export class WorkflowChildError extends AbortTaskRunError {
  constructor(readonly runId: string, readonly error: StructuredTaskError) {
    super(`Child run ${runId} failed: ${error.message}`, { code: "WORKFLOW_CHILD_FAILED", cause: error });
    this.name = "WorkflowChildError";
  }
}
