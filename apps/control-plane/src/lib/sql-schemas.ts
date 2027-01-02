/**
 * Embedded SQLite DDL for Durable Objects.
 * Kept strictly versioned and idempotent (`CREATE TABLE IF NOT EXISTS`).
 */

export const SCHEDULER_DO_DDL = `
CREATE TABLE IF NOT EXISTS scheduler_origin (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  origin TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  task_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  pool TEXT NOT NULL,
  runtime_profile TEXT NOT NULL,
  machine_preset TEXT NOT NULL DEFAULT 'basic',
  required_caps_json TEXT NOT NULL DEFAULT '[]',
  queue_name TEXT,
  queue_concurrency_limit INTEGER,
  concurrency_key TEXT,
  concurrency_limit INTEGER,
  tags_json TEXT NOT NULL DEFAULT '[]',
  parent_run_id TEXT,
  replayed_from TEXT,
  schedule_id TEXT,
  bundles_json TEXT,
  primary_region TEXT NOT NULL DEFAULT 'enam',
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  input_ref_json TEXT NOT NULL,
  status TEXT NOT NULL,
  workflow_clock INTEGER,
  resume_pending INTEGER NOT NULL DEFAULT 0,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  retry_backoff TEXT NOT NULL DEFAULT 'exponential',
  retry_factor REAL NOT NULL DEFAULT 2,
  retry_initial_delay_ms INTEGER NOT NULL DEFAULT 2000,
  retry_max_delay_ms INTEGER NOT NULL DEFAULT 120000,
  retry_randomize INTEGER NOT NULL DEFAULT 1,
  timeout_sec INTEGER NOT NULL DEFAULT 300,
  lease_duration_sec INTEGER NOT NULL DEFAULT 60,
  disconnect_grace_sec INTEGER NOT NULL DEFAULT 30,
  active_attempt_id TEXT,
  active_lease_id TEXT,
  active_runner_id TEXT,
  active_slot_id TEXT,
  output_ref_json TEXT,
  error_json TEXT,
  scheduled_for_ms INTEGER,
  release_wait_until_ms INTEGER,
  next_wakeup_at_ms INTEGER,
  ticket_seq INTEGER NOT NULL DEFAULT 0,
  archived_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_wakeup
  ON runs (next_wakeup_at_ms)
  WHERE next_wakeup_at_ms IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_runs_waiting_release
  ON runs (release_id, status)
  WHERE status = 'waiting_release';

CREATE INDEX IF NOT EXISTS idx_runs_status
  ON runs (status, updated_at_ms);

CREATE INDEX IF NOT EXISTS idx_runs_concurrency
  ON runs (concurrency_key, status, created_at_ms)
  WHERE concurrency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  idempotency_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  runner_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  lease_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  ack_deadline_ms INTEGER NOT NULL,
  lease_until_ms INTEGER NOT NULL,
  progress_pct INTEGER,
  progress_message TEXT,
  error_json TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attempts_run
  ON attempts (run_id, attempt_number DESC);

CREATE TABLE IF NOT EXISTS steps (
  run_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  output_ref_json TEXT NOT NULL,
  committed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, step_key)
);

-- A wait is both the active subscription and, once resolved, a replay record.
-- Never remove a receipt on consumption. A retried callback must not satisfy the next wait.
CREATE TABLE IF NOT EXISTS workflow_waits (
  run_id TEXT NOT NULL,
  wait_key TEXT NOT NULL,
  wait_json TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  outcome TEXT,
  PRIMARY KEY (run_id, wait_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_pending
  ON workflow_waits(run_id) WHERE outcome IS NULL;
CREATE TABLE IF NOT EXISTS workflow_events (
  run_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  name TEXT NOT NULL,
  data_json TEXT NOT NULL,
  target_key TEXT,
  ignored INTEGER NOT NULL DEFAULT 0,
  consumed_by TEXT,
  PRIMARY KEY (run_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_workflow_inbox
  ON workflow_events(run_id, name) WHERE consumed_by IS NULL AND ignored = 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_consumed
  ON workflow_events(run_id, consumed_by) WHERE consumed_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS schedules (
  schedule_id TEXT PRIMARY KEY,
  workflow INTEGER NOT NULL DEFAULT 0,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  release_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  pool TEXT NOT NULL,
  runtime_profile TEXT NOT NULL,
  machine_preset TEXT NOT NULL DEFAULT 'basic',
  required_caps_json TEXT NOT NULL DEFAULT '[]',
  queue_name TEXT,
  queue_concurrency_limit INTEGER,
  bundles_json TEXT,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  retry_backoff TEXT NOT NULL DEFAULT 'exponential',
  retry_factor REAL NOT NULL DEFAULT 2,
  retry_initial_delay_ms INTEGER NOT NULL DEFAULT 2000,
  retry_max_delay_ms INTEGER NOT NULL DEFAULT 120000,
  retry_randomize INTEGER NOT NULL DEFAULT 1,
  timeout_sec INTEGER NOT NULL DEFAULT 300,
  lease_duration_sec INTEGER NOT NULL DEFAULT 60,
  disconnect_grace_sec INTEGER NOT NULL DEFAULT 30,
  cron_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  enabled INTEGER NOT NULL DEFAULT 1,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  max_consecutive_failures INTEGER,
  paused_reason TEXT,
  next_fire_ms INTEGER,
  last_fire_ms INTEGER
);

CREATE TABLE IF NOT EXISTS managed_slots (
  slot_id TEXT PRIMARY KEY,
  instance_key TEXT NOT NULL,
  runtime_profile TEXT NOT NULL,
  busy_run_id TEXT,
  busy_attempt_id TEXT,
  quarantined_until_ms INTEGER,
  last_used_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_events (
  event_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at_ms INTEGER NOT NULL,
  delivered_at_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_outbox_run ON outbox_events (run_id);
CREATE INDEX IF NOT EXISTS idx_idempotency_expiry ON idempotency_keys (expires_at_ms);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_events (next_retry_at_ms)
  WHERE delivered_at_ms IS NULL;
`;

const QUEUE_AND_RETRY_COLUMNS = {
  machine_preset: "TEXT NOT NULL DEFAULT 'basic'",
  required_caps_json: "TEXT NOT NULL DEFAULT '[]'",
  queue_name: "TEXT",
  queue_concurrency_limit: "INTEGER",
  retry_backoff: "TEXT NOT NULL DEFAULT 'exponential'",
  retry_factor: "REAL NOT NULL DEFAULT 2",
  retry_initial_delay_ms: "INTEGER NOT NULL DEFAULT 2000",
  retry_max_delay_ms: "INTEGER NOT NULL DEFAULT 120000",
  retry_randomize: "INTEGER NOT NULL DEFAULT 1",
};

export const SCHEDULER_DO_COLUMN_UPGRADES = {
  runs: {
    ...QUEUE_AND_RETRY_COLUMNS,
    workflow_clock: "INTEGER",
    resume_pending: "INTEGER NOT NULL DEFAULT 0",
    tags_json: "TEXT NOT NULL DEFAULT '[]'",
    parent_run_id: "TEXT",
    replayed_from: "TEXT",
    schedule_id: "TEXT",
  },
  schedules: {
    ...QUEUE_AND_RETRY_COLUMNS,
    workflow: "INTEGER NOT NULL DEFAULT 0",
    consecutive_failures: "INTEGER NOT NULL DEFAULT 0",
    max_consecutive_failures: "INTEGER",
    paused_reason: "TEXT",
  },
};

// Legacy runs tables do not have queue_name until the column upgrades finish.
export const SCHEDULER_DO_POST_UPGRADE_DDL = `
CREATE INDEX IF NOT EXISTS idx_runs_queue
  ON runs (queue_name, status, created_at_ms)
  WHERE queue_name IS NOT NULL;
`;

export const POOL_DO_DDL = `
CREATE TABLE IF NOT EXISTS runners (
  runner_id TEXT PRIMARY KEY,
  runner_kind TEXT NOT NULL,
  session_id TEXT NOT NULL,
  arch TEXT NOT NULL,
  total_slots INTEGER NOT NULL,
  free_slots INTEGER NOT NULL,
  capabilities_json TEXT NOT NULL,
  dev_project_id TEXT,
  dev_environment TEXT,
  status TEXT NOT NULL DEFAULT 'online',
  last_seen_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS slot_assignments (
  slot_id TEXT PRIMARY KEY,
  runner_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  shard_id INTEGER NOT NULL,
  state TEXT NOT NULL, -- 'leased' | 'running' | 'draining'
  assigned_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS demands (
  ticket_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  shard_id INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  concurrency_key TEXT,
  required_caps_json TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  enqueued_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_demands_fair
  ON demands (project_id, priority DESC, enqueued_at_ms ASC);

CREATE TABLE IF NOT EXISTS project_fair_cursor (
  project_id TEXT PRIMARY KEY,
  last_dispatched_at_ms INTEGER NOT NULL
);
`;
