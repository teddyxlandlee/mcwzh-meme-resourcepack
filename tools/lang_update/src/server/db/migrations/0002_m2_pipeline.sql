-- 里程碑 2：AI 提案 / 人工裁决 / 校验 / 翻旧账 / 写回 / 打包。
-- 约定沿用 0001：UTC ISO 字符串、INTEGER 0/1 布尔、JSON 列 *_json、STRICT 表。

-- AI 批次：一次请求一行；失败/预算跳过也留痕
CREATE TABLE IF NOT EXISTS llm_batches (
  id             TEXT PRIMARY KEY,
  run_id         TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  batch_key      TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','skipped_budget')),
  model          TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  glossary_hash  TEXT NOT NULL,
  api_style      TEXT NOT NULL DEFAULT 'chat' CHECK (api_style IN ('chat','responses')),
  format_mode    TEXT NOT NULL DEFAULT 'json_object' CHECK (format_mode IN ('json_schema','json_object','none')),
  entry_count    INTEGER NOT NULL,
  cached         INTEGER NOT NULL DEFAULT 0 CHECK (cached IN (0,1)),
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  usd            REAL,
  request_json   TEXT NOT NULL,
  response_json  TEXT,
  error_json     TEXT,
  created_at     TEXT NOT NULL,
  started_at     TEXT,
  finished_at    TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_llm_batches_run ON llm_batches(run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_llm_batches_status ON llm_batches(status);
CREATE INDEX IF NOT EXISTS ix_llm_batches_key ON llm_batches(run_id, batch_key);

-- AI 候选：每条差异一条最新候选；重新生成覆盖
CREATE TABLE IF NOT EXISTS candidates (
  run_id         TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key            TEXT NOT NULL,
  verdict        TEXT NOT NULL CHECK (verdict IN ('KEEP','MODIFY','REVIEW','SKIP')),
  value          TEXT,
  evidence_json  TEXT NOT NULL DEFAULT '[]',
  confidence     REAL,
  risks_json     TEXT NOT NULL DEFAULT '[]',
  batch_id       TEXT REFERENCES llm_batches(id) ON DELETE SET NULL,
  model          TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  cached         INTEGER NOT NULL DEFAULT 0 CHECK (cached IN (0,1)),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_candidates_verdict ON candidates(run_id, verdict);

-- 提案缓存：模型 + prompt + 术语哈希 + 输入条目集合一致才命中
CREATE TABLE IF NOT EXISTS llm_cache (
  cache_key      TEXT PRIMARY KEY,
  model          TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  glossary_hash  TEXT NOT NULL,
  response_json  TEXT NOT NULL,
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  usd            REAL,
  created_at     TEXT NOT NULL,
  last_used_at   TEXT NOT NULL
) STRICT;

-- 结构化输出能力缓存：避免反复用已知不支持的档位打 4xx
CREATE TABLE IF NOT EXISTS llm_capabilities (
  endpoint         TEXT NOT NULL,
  model            TEXT NOT NULL,
  identifier       TEXT NOT NULL DEFAULT '',
  responses_schema INTEGER NOT NULL DEFAULT 0 CHECK (responses_schema IN (0,1)),
  chat_schema      INTEGER NOT NULL DEFAULT 0 CHECK (chat_schema IN (0,1)),
  chat_object      INTEGER NOT NULL DEFAULT 0 CHECK (chat_object IN (0,1)),
  checked_at       TEXT NOT NULL,
  last_error_json  TEXT,
  tested_json      TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (endpoint, model, identifier)
) STRICT;

-- 批量接受批次：用于整批撤回与审计
CREATE TABLE IF NOT EXISTS bulk_accept_batches (
  id             TEXT PRIMARY KEY,
  run_id         TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  filter_json    TEXT NOT NULL,
  accepted_count INTEGER NOT NULL,
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  undone_at      TEXT
) STRICT;

-- 人工裁决：没有行 = 待办；verdict 只有三种最终决定
CREATE TABLE IF NOT EXISTS review_decisions (
  run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  verdict     TEXT NOT NULL CHECK (verdict IN ('keep','modify','skip')),
  final_value TEXT,
  note        TEXT,
  actor       TEXT NOT NULL,
  batch_id    TEXT REFERENCES bulk_accept_batches(id) ON DELETE SET NULL,
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_review_decisions_batch ON review_decisions(batch_id);

-- 裁决修订史：永久保留；打回/批量接受/撤回也记
CREATE TABLE IF NOT EXISTS decision_revisions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id         TEXT NOT NULL,
  key            TEXT NOT NULL,
  revision       INTEGER NOT NULL,
  action         TEXT NOT NULL,
  before_json    TEXT,
  after_json     TEXT,
  candidate_json TEXT,
  evidence_json  TEXT,
  actor          TEXT,
  note           TEXT,
  created_at     TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ix_decision_revisions_entry
  ON decision_revisions(run_id, key, id DESC);

-- 确定性校验：每条裁决结果的最新检查
CREATE TABLE IF NOT EXISTS entry_validations (
  run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key           TEXT NOT NULL,
  value         TEXT,
  status        TEXT NOT NULL CHECK (status IN ('ok','warn','error','skipped')),
  issues_json   TEXT NOT NULL DEFAULT '[]',
  inputs_hash   TEXT NOT NULL,
  checked_at    TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_entry_validations_status ON entry_validations(run_id, status);

-- 翻旧账修正：作为本轮写回的一部分；同一层同一键唯一
CREATE TABLE IF NOT EXISTS legacy_corrections (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  layer        TEXT NOT NULL CHECK (layer IN ('main','sfw','sfc')),
  key          TEXT NOT NULL,
  before_value TEXT,
  after_value  TEXT NOT NULL,
  note         TEXT,
  actor        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','applied','discarded')),
  validation_status TEXT CHECK (validation_status IN ('ok','warn','error','skipped')),
  validation_json   TEXT NOT NULL DEFAULT '[]',
  checked_at        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  applied_at   TEXT,
  UNIQUE (run_id, layer, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_legacy_corrections_run ON legacy_corrections(run_id, status);

-- 写回：预演与正式写各留一行；备份目录相对 data/
CREATE TABLE IF NOT EXISTS writebacks (
  id               TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  status           TEXT NOT NULL CHECK (status IN ('preview','applied','audited','rolled_back','failed')),
  stats_json       TEXT NOT NULL,
  blockers_json    TEXT NOT NULL DEFAULT '[]',
  warnings_json    TEXT NOT NULL DEFAULT '[]',
  inputs_json      TEXT NOT NULL,
  output_sha1_json TEXT,
  backup_dir       TEXT,
  audit_json       TEXT,
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  applied_at       TEXT,
  audited_at       TEXT,
  rolled_back_at   TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_writebacks_run ON writebacks(run_id, created_at DESC);

-- 打包任务
CREATE TABLE IF NOT EXISTS builds (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  writeback_id TEXT REFERENCES writebacks(id) ON DELETE SET NULL,
  status       TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed')),
  target       TEXT NOT NULL,
  command      TEXT NOT NULL,
  log          TEXT,
  outputs_json TEXT,
  error_json   TEXT,
  created_at   TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_builds_run ON builds(run_id, created_at DESC);

-- 新增设置项（已存在则保留）
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('llm.baseUrl', '', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.model', '', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.apiKey', '', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.temperature', '0.3', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.maxTokens', '2048', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.batchSize', '40', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.roundBudgetUsd', '1.00', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.usdPerMInput', '0', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.usdPerMOutput', '0', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.promptVersion', 'memify-v1', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.formatProfile', 'auto', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.timeoutMs', '120000', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('validation.maxLengthRatio', '2.0', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('validation.minLengthRatio', '0.2', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('validation.maxChars', '200', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('safeWordsFile', '', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
