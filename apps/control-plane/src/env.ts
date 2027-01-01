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
  MANAGED_CONTAINER_ROUTE?: "legacy" | "durable_object";
  MANAGED_MAX_INSTANCES?: string;
  /** HMAC signing secret for runId-scoped read tokens & attempt tokens. */
  JWT_SIGNING_SECRET?: string;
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
}

export function bypassLocalRunnerAuth(env: Env): boolean {
  return env.ENVIRONMENT === "development" && env.LOCAL_RUNNER_AUTH_BYPASS === "1";
}
