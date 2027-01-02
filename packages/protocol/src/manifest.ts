import { z } from "zod";

export const TargetArchSchema = z.enum(["linux/amd64", "linux/arm64"]);
export type TargetArch = z.infer<typeof TargetArchSchema>;

export const RuntimeProfileSchema = z.enum([
  "worker",
  "node24-slim",
  "node22-slim",
  "node22-media",
  "node22-browser",
]);
export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>;

/** User-facing runtime setting: `"auto"` lets the builder route I/O tasks to Workers and native/heavy tasks to Containers. */
export type TaskRuntimeOption = RuntimeProfile | "auto";

export const BundleRefSchema = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/, "Expected lowercase hex SHA-256"),
  r2Key: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  format: z.enum(["tar.zst", "tar.gz", "mjs"]).default("tar.zst"),
});
export type BundleRef = z.infer<typeof BundleRefSchema>;

export const MachinePresetSchema = z.enum([
  "io",
  "lite",
  "basic",
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
]);
export type MachinePreset = z.infer<typeof MachinePresetSchema>;

export const RetryPolicySchema = z.object({
  /** Set to 1 for at-most-once semantics on expensive/non-idempotent GPU or AI jobs. */
  maxAttempts: z.number().int().min(1).max(20).default(3),
  backoff: z.enum(["exponential", "fixed"]).default("exponential"),
  factor: z.number().min(1).max(10).default(2),
  initialDelayMs: z.number().int().min(200).max(300_000).default(2_000),
  maxDelayMs: z.number().int().min(500).max(3_600_000).default(120_000),
  randomize: z.boolean().default(true),
  /** Grace window before expiring lease on transient self-hosted network disconnect. */
  disconnectGraceSec: z.number().int().min(0).max(1_800).default(30),
});
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

export const TaskManifestEntrySchema = z.object({
  id: z.string().min(1).max(128),
  workflow: z.boolean().optional(),
  entrypoint: z.string().min(1),
  exportName: z.string().min(1),
  runtime: RuntimeProfileSchema.default("node22-slim"),
  machine: MachinePresetSchema.default("basic"),
  pool: z.string().min(1).default("cloudflare"),
  /** Named queue & concurrency limit (e.g. "product-pipeline" with concurrencyLimit: 1). */
  queueName: z.string().min(1).max(128).optional(),
  queueConcurrencyLimit: z.number().int().min(1).max(10_000).optional(),
  /** Max run duration in seconds (supports up to 7 days for long-running self-hosted crawlers). */
  timeoutSec: z.number().int().min(1).max(604_800).default(300),
  leaseDurationSec: z.number().int().min(15).max(600).default(60),
  requiredCaps: z.array(z.string()).default([]),
  concurrencyLimit: z.number().int().min(1).max(10_000).optional(),
  /** Optional diagnostic explaining why auto-routing selected Worker vs Container. */
  executionReason: z.string().max(256).optional(),
  // Parse the empty input through the field defaults when retry is omitted.
  retry: RetryPolicySchema.prefault({}),
});
export type TaskManifestEntry = z.infer<typeof TaskManifestEntrySchema>;

export const ScheduleCircuitBreakerSchema = z.object({
  /** Auto-pause this schedule after N consecutive terminal failures to stop wasted spend. */
  maxConsecutiveFailures: z.number().int().min(1).max(100),
});
export type ScheduleCircuitBreaker = z.infer<typeof ScheduleCircuitBreakerSchema>;

export const ScheduleManifestEntrySchema = z.object({
  id: z.string().min(1).max(128),
  taskId: z.string().min(1).max(128),
  cron: z.string().min(5),
  timezone: z.string().default("UTC"),
  enabled: z.boolean().default(true),
  /** Optional environment allow-list (case-insensitive, e.g. ["production"]). */
  environments: z.array(z.string().min(1).max(64)).max(16).optional(),
  circuitBreaker: ScheduleCircuitBreakerSchema.optional(),
});
export type ScheduleManifestEntry = z.infer<typeof ScheduleManifestEntrySchema>;

/**
 * Two-Layer Immutable Release Manifest:
 * - Layer 1: Platform-maintained fixed base runtime image (pinned by sha256 digest, multi-arch amd64/arm64)
 * - Layer 2: Content-addressed R2 bundles split into `codeBundle` (fast 5-15s build)
 *            and arch-specific `depsBundles` (rebuilt only on lockfile change)
 */
export const ReleaseManifestSchema = z.object({
  schemaVersion: z.literal(2),
  releaseId: z.string().min(1),
  projectId: z.string().min(1),
  environment: z.string().min(1),
  commitSha: z.string().optional(),
  taskContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  runtimeProfile: RuntimeProfileSchema,
  /** Platform base runtime OCI image pinned by immutable sha256 digest (NEVER :latest). */
  runtimeImageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  codeBundle: BundleRefSchema,
  /** Optional workerd-compatible ESM bundle for native Cloudflare Workers V8 Isolate execution ($0 I/O wait). */
  workerBundle: BundleRefSchema.optional(),
  // A release can target only one architecture.
  depsBundles: z.partialRecord(TargetArchSchema, BundleRefSchema),
  tasks: z.array(TaskManifestEntrySchema).min(1),
  schedules: z.array(ScheduleManifestEntrySchema).default([]),
  createdAt: z.string().datetime(),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;
