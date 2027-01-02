import { z } from "zod";
import { RunIdSchema } from "./ids.js";
import { MachinePresetSchema, TargetArchSchema, RuntimeProfileSchema } from "./manifest.js";

/**
 * Claim-Check payload representation:
 * Payloads <= 128 KiB can be carried inline; larger payloads are transparently
 * offloaded to R2 and referenced by key + sha256.
 */
export const INLINE_PAYLOAD_LIMIT_BYTES = 128 * 1024;

export const PayloadRefSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("inline"),
    json: z.unknown().optional(),
    sizeBytes: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("r2"),
    r2Key: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().nonnegative(),
    presignedGetUrl: z.string().url().optional(),
  }),
]);
export type PayloadRef = z.infer<typeof PayloadRefSchema>;

export const RunnerKindSchema = z.enum(["managed", "worker", "self-hosted", "dev"]);
export type RunnerKind = z.infer<typeof RunnerKindSchema>;

export const ActiveAttemptReportSchema = z.object({
  runId: RunIdSchema,
  attemptId: z.string().min(1),
  leaseId: z.string().min(1),
  slotId: z.string().min(1),
});
export type ActiveAttemptReport = z.infer<typeof ActiveAttemptReportSchema>;

export const LeaseHeartbeatItemSchema = z.object({
  runId: RunIdSchema,
  attemptId: z.string().min(1),
  leaseId: z.string().min(1),
  progressPct: z.number().min(0).max(100).optional(),
  progressMessage: z.string().max(256).optional(),
});
export type LeaseHeartbeatItem = z.infer<typeof LeaseHeartbeatItemSchema>;

export const StructuredTaskErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
  stack: z.string().optional(),
  retryable: z.boolean().default(true),
  retryAtMs: z.number().int().positive().optional(),
  exitCode: z.number().int().optional(),
});
export type StructuredTaskError = z.infer<typeof StructuredTaskErrorSchema>;

const waitKey = z.string().min(1).max(128);
export const WorkflowEventNameSchema = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/);
export const WorkflowWaitSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sleep"), key: waitKey, untilMs: z.number().int().min(0).max(8.64e15) }),
  z.object({
    kind: z.literal("event"),
    key: waitKey,
    name: WorkflowEventNameSchema,
    approval: z.literal(true).optional(),
    timeoutMs: z.number().int().positive().max(8e15).optional(),
  }),
  z.object({ kind: z.literal("child"), key: waitKey, runId: RunIdSchema }),
]);
export type WorkflowWait = z.infer<typeof WorkflowWaitSchema>;
export const WorkflowResumeSchema = z.object({
  wait: WorkflowWaitSchema,
  outcome: z.enum(["ready", "timeout"]),
  data: z.unknown().optional(),
});
export type WorkflowResume = z.infer<typeof WorkflowResumeSchema>;

export const WorkflowContinueAsNewSchema = z.object({
  input: PayloadRefSchema,
  delayMs: z.number().int().min(0).max(31_536_000_000).optional(),
});
export type WorkflowContinueAsNew = z.infer<typeof WorkflowContinueAsNewSchema>;

export const ExecutePayloadSchema = z.object({
  workflowResumes: z.record(z.string(), WorkflowResumeSchema).optional(),
  runId: RunIdSchema,
  projectId: z.string().min(1),
  environment: z.string().min(1),
  taskId: z.string().min(1),
  releaseId: z.string().min(1),
  attemptId: z.string().min(1),
  attemptNumber: z.number().int().min(1),
  maxAttempts: z.number().int().min(1).default(3),
  leaseId: z.string().min(1),
  leaseDurationSec: z.number().int().min(15),
  timeoutSec: z.number().int().min(1),
  slotId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  runtimeProfile: RuntimeProfileSchema,
  machine: MachinePresetSchema.default("basic").optional(),
  /** Absent in `dev` mode (local source hot-reload). */
  bundles: z
    .object({
      codeUrl: z.string().url(),
      codeSha256: z.string(),
      depsUrl: z.string().url().optional(),
      depsSha256: z.string().optional(),
    })
    .optional(),
  input: PayloadRefSchema,
  /** Scoped attempt token for direct log ingestion, artifact upload & child task triggerAndWait. */
  attemptToken: z.string().min(1),
  /** Pool-scoped decrypted runtime secrets (NEVER persisted in DO SQLite; NEVER sent to `dev` runners). */
  secrets: z.record(z.string(), z.string()).optional(),
  /** Existing durable step outputs keyed by stepKey for checkpoint resume. */
  completedSteps: z.record(z.string(), PayloadRefSchema).default({}),
});
export type ExecutePayload = z.infer<typeof ExecutePayloadSchema>;

/** Messages sent from Runner (Self-Hosted Agent or Dev CLI) -> PoolDO over WSS */
export const RunnerToPoolMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("register"),
    runnerId: z.string().min(1),
    runnerKind: RunnerKindSchema,
    sessionId: z.string().min(1),
    protocolVersion: z.literal(2),
    arch: TargetArchSchema,
    totalSlots: z.number().int().min(1).max(1024),
    capabilities: z.array(z.string()).default([]),
    /** Dev runner binds strictly to one non-production personal/dev environment. */
    devScope: z
      .object({
        projectId: z.string().min(1),
        environment: z.string().min(1),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("reportCapacity"),
    runnerId: z.string().min(1),
    sessionId: z.string().min(1),
    freeSlots: z.number().int().nonnegative(),
    activeAttempts: z.array(ActiveAttemptReportSchema),
  }),
  z.object({
    type: z.literal("ack"),
    runId: RunIdSchema,
    attemptId: z.string().min(1),
    leaseId: z.string().min(1),
    slotId: z.string().min(1),
  }),
  z.object({
    type: z.literal("heartbeatBatch"),
    runnerId: z.string().min(1),
    sessionId: z.string().min(1),
    leases: z.array(LeaseHeartbeatItemSchema).max(500),
  }),
  z.object({
    type: z.literal("stepCommit"),
    runId: RunIdSchema,
    attemptId: z.string().min(1),
    leaseId: z.string().min(1),
    stepKey: z.string().min(1),
    output: PayloadRefSchema,
  }),
  z.object({
    type: z.literal("complete"),
    suspend: WorkflowWaitSchema.optional(),
    continueAsNew: WorkflowContinueAsNewSchema.optional(),
    runId: RunIdSchema,
    attemptId: z.string().min(1),
    leaseId: z.string().min(1),
    slotId: z.string().min(1),
    ok: z.boolean(),
    output: PayloadRefSchema.optional(),
    error: StructuredTaskErrorSchema.optional(),
  }),
  z.object({
    type: z.literal("cancelAck"),
    runId: RunIdSchema,
    attemptId: z.string().min(1),
    leaseId: z.string().min(1),
    slotId: z.string().min(1),
    terminated: z.boolean(),
  }),
]);
export type RunnerToPoolMessage = z.infer<typeof RunnerToPoolMessageSchema>;

/** Messages sent from PoolDO -> Runner over WSS */
export const PoolToRunnerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("registered"),
    sessionId: z.string().min(1),
    heartbeatIntervalSec: z.number().int().min(5).max(120),
    /** Orphaned attempts the runner reported that are no longer valid and must be killed. */
    killOrphans: z.array(
      z.object({
        runId: RunIdSchema,
        attemptId: z.string().min(1),
        leaseId: z.string().min(1),
      })
    ),
  }),
  z.object({
    type: z.literal("execute"),
    payload: ExecutePayloadSchema,
  }),
  z.object({
    type: z.literal("heartbeatResult"),
    results: z.array(
      z.object({
        runId: RunIdSchema,
        attemptId: z.string().min(1),
        leaseId: z.string().min(1),
        valid: z.boolean(),
        leaseUntilMs: z.number().int().optional(),
        shouldCancel: z.boolean().default(false),
      })
    ),
  }),
  z.object({
    type: z.literal("completeAck"),
    runId: RunIdSchema,
    attemptId: z.string().min(1),
    accepted: z.boolean(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("cancel"),
    runId: RunIdSchema,
    attemptId: z.string().min(1),
    leaseId: z.string().min(1),
    reason: z.string().default("cancelled_by_user"),
  }),
  z.object({
    type: z.literal("kick"),
    reason: z.string(),
  }),
]);
export type PoolToRunnerMessage = z.infer<typeof PoolToRunnerMessageSchema>;

export const LogEntrySchema = z.object({
  ts: z.number().int(),
  stream: z.enum(["stdout", "stderr", "sdk"]),
  level: z.enum(["debug", "info", "warn", "error"]).default("info"),
  message: z.string().max(32_768),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type LogEntry = z.infer<typeof LogEntrySchema>;

export const StreamLogsRequestSchema = z.object({
  runId: RunIdSchema,
  attemptId: z.string().min(1),
  entries: z.array(LogEntrySchema).min(1).max(500),
});
export type StreamLogsRequest = z.infer<typeof StreamLogsRequestSchema>;
