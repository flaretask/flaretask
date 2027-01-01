import { z } from "zod";
import { RunIdSchema } from "./ids.js";
import { RunStatusSchema } from "./states.js";
import { PayloadRefSchema, StructuredTaskErrorSchema, WorkflowEventNameSchema, WorkflowWaitSchema } from "./runner-protocol.js";

export const WorkflowEventRequestSchema = z.object({
  name: WorkflowEventNameSchema,
  waitKey: z.string().min(1).max(128).optional(),
  data: z.unknown().refine((value) => value !== undefined, "Include event data or null"),
  idempotencyKey: z.string().min(1).max(256),
}).strict();
export type WorkflowEventRequest = z.infer<typeof WorkflowEventRequestSchema>;
export const WorkflowEventResponseSchema = z.object({
  accepted: z.boolean(),
  deduplicated: z.boolean(),
  status: RunStatusSchema,
});
export type WorkflowEventResponse = z.infer<typeof WorkflowEventResponseSchema>;

/**
 * Release resolution strategy (eliminates Vercel-deploys-before-task-ready 409 outage):
 * - `strict-with-grace` (default): if preferredReleaseId/taskContentHash is still building,
 *   accept request and hold run in `waiting_release` up to `releaseWaitTimeoutSec`.
 * - `strict`: fail fast if preferred release is not yet `ready`.
 * - `latest`: resolve current environment default release at enqueue time.
 */
export const ReleaseModeSchema = z.enum(["strict-with-grace", "strict", "latest"]);
export type ReleaseMode = z.infer<typeof ReleaseModeSchema>;

export const TriggerTaskRequestSchema = z.object({
  taskId: z.string().min(1).max(128),
  // No-payload triggers can omit input when serialized to JSON.
  input: z.unknown().optional(),
  idempotencyKey: z.string().min(1).max(256).optional(),
  /** Custom idempotency TTL in seconds (e.g. 120 for "2m" debounce, 2592000 for "30d"). Defaults to 7d. */
  idempotencyKeyTtlSec: z.number().int().min(1).max(31_536_000).optional(),
  /** Delay as seconds OR human duration string ("25s", "24h", "3d") OR ISO-8601 timestamp. */
  delay: z.union([z.number().nonnegative(), z.string().min(1)]).optional(),
  delaySec: z.number().int().min(0).max(31_536_000).optional(),
  runAt: z.string().datetime().optional(),
  concurrencyKey: z.string().min(1).max(256).optional(),
  queueOverride: z.string().min(1).max(128).optional(),
  tags: z.array(z.string().min(1).max(64)).max(16).optional(),
  parentRunId: RunIdSchema.optional(),
  preferredReleaseId: z.string().min(1).optional(),
  taskContentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  releaseMode: ReleaseModeSchema.default("strict-with-grace"),
  releaseWaitTimeoutSec: z.number().int().min(5).max(600).default(120),
  poolOverride: z.string().min(1).optional(),
  issuePublicReadToken: z
    .object({
      ttlSec: z.number().int().min(30).max(86_400).default(900),
    })
    .optional(),
});
export type TriggerTaskRequest = z.infer<typeof TriggerTaskRequestSchema>;

export const TriggerTaskResponseSchema = z.object({
  replayedFrom: RunIdSchema.optional(),
  runId: RunIdSchema,
  status: RunStatusSchema,
  releaseId: z.string().min(1),
  deduplicated: z.boolean(),
  publicAccessToken: z.string().optional(),
});
export type TriggerTaskResponse = z.infer<typeof TriggerTaskResponseSchema>;

export const RunDetailSchema = z.object({
  replayedFrom: RunIdSchema.nullish(),
  workflow: z.boolean().optional(),
  waitingFor: WorkflowWaitSchema.optional(),
  waitDeadlineMs: z.number().int().nullable().optional(),
  runId: RunIdSchema,
  projectId: z.string(),
  environment: z.string(),
  taskId: z.string(),
  releaseId: z.string(),
  status: RunStatusSchema,
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  pool: z.string(),
  queueName: z.string().nullable().optional(),
  concurrencyKey: z.string().nullable(),
  tags: z.array(z.string()).default([]),
  parentRunId: z.string().nullable().optional(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
  scheduledForMs: z.number().int().nullable(),
  output: PayloadRefSchema.nullable(),
  error: StructuredTaskErrorSchema.nullable(),
});
export type RunDetail = z.infer<typeof RunDetailSchema>;
