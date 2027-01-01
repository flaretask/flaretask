-- Migration 0002: Add SDK DX fields (named queue, tags, scheduled_for_ms) to run_read_index
ALTER TABLE run_read_index ADD COLUMN queue_name TEXT;
ALTER TABLE run_read_index ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE run_read_index ADD COLUMN scheduled_for_ms INTEGER;

CREATE INDEX IF NOT EXISTS idx_run_read_index_scheduled
  ON run_read_index (project_id, environment, status, scheduled_for_ms ASC);
