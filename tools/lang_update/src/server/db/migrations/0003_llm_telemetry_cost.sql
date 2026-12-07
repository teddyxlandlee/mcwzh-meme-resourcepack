-- 里程碑 2.1：LLM 调用现场与成本
-- 1) 每个 HTTP 调用一行，保留完整请求/响应/错误，便于排查；
-- 2) 记录缓存命中/未命中 token，按 DeepSeek 峰谷价自动计价；
-- 3) 重试与计价设置。

ALTER TABLE llm_batches ADD COLUMN currency TEXT;
ALTER TABLE llm_batches ADD COLUMN cache_hit_tokens INTEGER;
ALTER TABLE llm_batches ADD COLUMN cache_miss_tokens INTEGER;

ALTER TABLE llm_cache ADD COLUMN currency TEXT;
ALTER TABLE llm_cache ADD COLUMN cache_hit_tokens INTEGER;
ALTER TABLE llm_cache ADD COLUMN cache_miss_tokens INTEGER;

CREATE TABLE IF NOT EXISTS llm_attempts (
  id               TEXT PRIMARY KEY,
  batch_id         TEXT NOT NULL REFERENCES llm_batches(id) ON DELETE CASCADE,
  attempt_no       INTEGER NOT NULL,
  api_style        TEXT NOT NULL,
  format_mode      TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (
    status IN ('ok','parse_error','schema_error','http_error','network_error','timeout')
  ),
  http_status      INTEGER,
  model            TEXT NOT NULL,
  request_json     TEXT NOT NULL,
  response_text    TEXT,
  error_json       TEXT,
  input_tokens     INTEGER,
  output_tokens    INTEGER,
  cache_hit_tokens INTEGER,
  cache_miss_tokens INTEGER,
  cost             REAL,
  currency         TEXT,
  started_at       TEXT NOT NULL,
  finished_at      TEXT NOT NULL,
  duration_ms      INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ix_llm_attempts_batch
  ON llm_attempts(batch_id, attempt_no);

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('llm.pricingMode', 'auto', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.currency', 'CNY', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.networkRetries', '2', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.jsonRetries', '2', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
