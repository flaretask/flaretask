-- Migration 0003: Archive retention GC indexes, archived output/metadata columns, multi-shard idempotency ledger, and failure alert webhooks
ALTER TABLE run_read_index ADD COLUMN output_ref_json TEXT;
ALTER TABLE run_read_index ADD COLUMN concurrency_key TEXT;
ALTER TABLE run_read_index ADD COLUMN parent_run_id TEXT;

CREATE INDEX IF NOT EXISTS idx_run_read_index_gc
  ON run_read_index (project_id, environment, status, updated_at_ms ASC);

CREATE INDEX IF NOT EXISTS idx_run_read_index_global_gc
  ON run_read_index (status, updated_at_ms ASC);

CREATE TABLE IF NOT EXISTS shard_idempotency_keys (
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (project_id, environment, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_shard_idempotency_expiry
  ON shard_idempotency_keys (expires_at_ms);

CREATE TABLE IF NOT EXISTS alert_webhooks (
  webhook_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '["run.dlq"]',
  secret_ciphertext_b64 TEXT,
  secret_iv_b64 TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (project_id, environment, url)
);

CREATE INDEX IF NOT EXISTS idx_alert_webhooks_lookup
  ON alert_webhooks (project_id, environment, enabled);
