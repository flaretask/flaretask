-- D1 Control Plane Catalog & Async Read Index (v0.2)

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  -- Cloudflare DO locationHint for managed container data locality (enam, wnam, weur, eeur, apac)
  primary_region TEXT NOT NULL DEFAULT 'enam',
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS environments (
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  default_release_id TEXT,
  -- Starts at 1 SchedulerDO per (project, env); increase cleanly for high-throughput tenants
  scheduler_shard_count INTEGER NOT NULL DEFAULT 1,
  managed_max_concurrency INTEGER NOT NULL DEFAULT 20,
  managed_sleep_after_sec INTEGER NOT NULL DEFAULT 60,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, environment),
  FOREIGN KEY (project_id) REFERENCES projects(project_id)
);

CREATE TABLE IF NOT EXISTS releases (
  release_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  commit_sha TEXT,
  task_content_hash TEXT NOT NULL,
  -- Two-phase tombstone GC: building -> verifying -> ready -> draining -> tombstoned -> purged
  status TEXT NOT NULL,
  runtime_profile TEXT NOT NULL,
  runtime_image_digest TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  failure_stage TEXT,
  failure_reason TEXT,
  draining_since_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_releases_lookup
  ON releases (project_id, environment, task_content_hash, status);

CREATE TABLE IF NOT EXISTS resource_pools (
  pool_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL, -- 'managed' | 'self-hosted' | 'dev'
  name TEXT NOT NULL,
  -- JSON array of allowed project_ids (supports multi-project shared self-hosted GPU/VPS pools)
  allowed_projects_json TEXT NOT NULL,
  max_concurrency INTEGER NOT NULL DEFAULT 100,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runners (
  runner_id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  runner_kind TEXT NOT NULL, -- 'self-hosted' | 'dev'
  token_hash TEXT NOT NULL,
  arch TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'draining' | 'revoked'
  last_seen_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  FOREIGN KEY (pool_id) REFERENCES resource_pools(pool_id)
);

CREATE TABLE IF NOT EXISTS encrypted_secrets (
  secret_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  name TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  -- Optional least-privilege scoping: null = all authorized non-dev pools; JSON array = restricted pools
  allowed_pool_ids_json TEXT,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (project_id, environment, name)
);

CREATE TABLE IF NOT EXISTS api_keys (
  key_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'revoked'
  created_at_ms INTEGER NOT NULL
);

-- Async Read Model populated by Outbox -> Queues (for Console list/filter/DLQ & runs.list)
CREATE TABLE IF NOT EXISTS run_read_index (
  run_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  task_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  pool TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_run_read_index_console
  ON run_read_index (project_id, environment, status, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS dlq_entries (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  task_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  error_code TEXT NOT NULL,
  error_message TEXT NOT NULL,
  failed_at_ms INTEGER NOT NULL,
  replayed_run_id TEXT
);
