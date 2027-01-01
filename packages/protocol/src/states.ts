import { z } from "zod";

export const RunStatusSchema = z.enum([
  "waiting_release", // strict-with-grace: release still building/verifying
  "scheduled",       // future runAt not yet reached
  "queued",          // eligible for dispatch, waiting on slot / concurrency key
  "leased",          // SchedulerDO granted lease, awaiting runner ack
  "running",         // runner acknowledged execution
  "waiting",         // durable workflow suspended, no active lease or concurrency slot
  "retry_wait",      // retryable error or lease expiry, backing off
  "cancelling",      // cancel accepted while active, awaiting hard-kill confirm or lease expiry
  "succeeded",       // terminal: valid lease submitted output
  "failed",          // terminal: non-retryable failure, retries exhausted (DLQ), or release timeout
  "cancelled",       // terminal: cancellation confirmed
]);

export type RunStatus = z.infer<typeof RunStatusSchema>;

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "succeeded",
  "failed",
  "cancelled",
]);

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

const ALLOWED_RUN_TRANSITIONS: Record<RunStatus, ReadonlySet<RunStatus>> = {
  waiting_release: new Set(["scheduled", "queued", "failed", "cancelled"]),
  scheduled: new Set(["queued", "cancelled"]),
  queued: new Set(["leased", "cancelled", "failed"]),
  leased: new Set(["running", "retry_wait", "cancelling", "failed", "cancelled"]),
  running: new Set(["succeeded", "failed", "retry_wait", "cancelling", "waiting"]),
  waiting: new Set(["queued", "cancelled", "failed"]),
  retry_wait: new Set(["queued", "cancelled"]),
  cancelling: new Set(["cancelled"]),
  succeeded: new Set([]),
  failed: new Set([]),
  cancelled: new Set([]),
};

export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return ALLOWED_RUN_TRANSITIONS[from].has(to);
}

export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransitionRun(from, to)) {
    throw new Error(`Illegal run state transition: ${from} -> ${to}`);
  }
}

export const AttemptStatusSchema = z.enum([
  "leased",
  "running",
  "suspended",
  "succeeded",
  "failed",
  "ack_timeout",
  "lease_expired",
  "cancelled",
]);

export type AttemptStatus = z.infer<typeof AttemptStatusSchema>;

/**
 * Two-phase tombstone Release lifecycle (eliminates TOCTOU image/bundle GC races):
 * building -> verifying -> ready -> draining -> tombstoned -> purged
 */
export const ReleaseStatusSchema = z.enum([
  "building",
  "verifying",
  "ready",
  "failed",
  "draining",
  "tombstoned",
  "purged",
]);

export type ReleaseStatus = z.infer<typeof ReleaseStatusSchema>;

const ALLOWED_RELEASE_TRANSITIONS: Record<ReleaseStatus, ReadonlySet<ReleaseStatus>> = {
  building: new Set(["verifying", "failed"]),
  verifying: new Set(["ready", "failed"]),
  ready: new Set(["draining"]),
  failed: new Set(["tombstoned"]),
  draining: new Set(["tombstoned"]),
  tombstoned: new Set(["purged"]),
  purged: new Set([]),
};

export function canTransitionRelease(from: ReleaseStatus, to: ReleaseStatus): boolean {
  return ALLOWED_RELEASE_TRANSITIONS[from].has(to);
}
