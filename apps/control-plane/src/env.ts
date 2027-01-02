export interface OutboxQueueMessage {
  eventId: string;
  eventType:
    | "run.created"
    | "run.updated"
    | "run.succeeded"
    | "run.failed"
    | "run.cancelled"
    | "run.dlq";
  tenantId: string;
  projectId: string;
  environment: string;
  runId: string;
  taskId: string;
  releaseId: string;
  pool: string;
  queueName?: string | null;
  concurrencyKey?: string | null;
  parentRunId?: string | null;
  outputRefJson?: string | null;
  callbackOrigin?: string | null;
  tags?: string[];
  scheduledForMs?: number | null;
  status: string;
  workflow?: boolean;
  attemptCount: number;
  errorCode?: string;
  errorMessage?: string;
  createdAtMs?: number;
  timestampMs: number;
}

export interface Env {
  CATALOG_DB: D1Database;
  ARTIFACTS_BUCKET: R2Bucket;
  EVENTS_QUEUE: Queue<OutboxQueueMessage>;
  SCHEDULER_DO: DurableObjectNamespace;
  POOL_DO: DurableObjectNamespace;
  /** Historical namespace for draining pre-migration attempts. */
  INSTANCE_DO: DurableObjectNamespace;
  MANAGED_INSTANCE_DO: DurableObjectNamespace;
  MANAGED_CAPACITY_DO: DurableObjectNamespace;
  /** Optional Service Binding to the Companion Worker Executor (`{worker}-exec`) for $0-I/O-wait V8 Isolate tasks. */
  WORKER_EXECUTOR?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  MANAGED_CONTAINER_ROUTE?: "legacy" | "durable_object";
  MANAGED_BASE_IMAGE?: "cloudflare/debian-trixie";
  MANAGED_MAX_INSTANCES?: string;
  /** Fast idle sleep timeout (seconds) applied when SchedulerDO confirms no work is queued or imminent. */
  ADAPTIVE_IDLE_SLEEP_SEC?: string;
  /** Expected SHA-256 hex digest of `platform/supervisor/runtime-supervisor.mjs` verified during container boot. */
  SUPERVISOR_EXPECTED_SHA256?: string;
  /** HMAC signing secret for runId-scoped read tokens & attempt tokens. */
  JWT_SIGNING_SECRET?: string;
  /** Optional previous signing secret accepted during zero-downtime key rotation. */
  PREVIOUS_JWT_SIGNING_SECRET?: string;
  /** Optional independent AES-256-GCM master secret for D1 vault (defaults to JWT_SIGNING_SECRET). */
  VAULT_ENCRYPTION_SECRET?: string;
  /** Optional previous vault secret accepted during zero-downtime vault rotation. */
  PREVIOUS_VAULT_ENCRYPTION_SECRET?: string;
  /** Optional local supervisor endpoint when running outside Cloudflare Containers. */
  LOCAL_SUPERVISOR_URL?: string;
  /** Local Miniflare fixtures only. A deployed development Worker still requires authentication. */
  LOCAL_RUNNER_AUTH_BYPASS?: string;
  /** Callback URL reachable by managed runtime supervisor (used for local E2E & container callbacks). */
  CONTROL_PLANE_CALLBACK_URL?: string;
  /** Optional local task module path override for dev/E2E managed supervisor tests. */
  LOCAL_SUPERVISOR_ENTRY_PATH?: string;
  ENVIRONMENT: string;
  DEFAULT_SLEEP_AFTER_SEC: string;
  MAX_ALARM_BATCH_SIZE: string;
  HOT_RETENTION_DAYS: string;
  ARCHIVE_RETENTION_DAYS?: string;
  /** Optional zero-config global alert webhook endpoint for DLQ terminal failures. */
  ALERT_WEBHOOK_URL?: string;
  /** Optional HMAC-SHA256 signing secret for ALERT_WEBHOOK_URL. */
  ALERT_WEBHOOK_SECRET?: string;
}

export function bypassLocalRunnerAuth(env: Env): boolean {
  return env.ENVIRONMENT === "development" && env.LOCAL_RUNNER_AUTH_BYPASS === "1";
}

export function resolveVaultSecrets(env: Env): { primary?: string; previous?: string } {
  return {
    primary: env.VAULT_ENCRYPTION_SECRET?.trim() || env.JWT_SIGNING_SECRET,
    previous: env.PREVIOUS_VAULT_ENCRYPTION_SECRET?.trim() || env.PREVIOUS_JWT_SIGNING_SECRET,
  };
}
