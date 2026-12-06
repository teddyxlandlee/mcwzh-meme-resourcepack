CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- Mojang 版本清单整体缓存；单行表
CREATE TABLE IF NOT EXISTS manifest_meta (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  source_url      TEXT NOT NULL,
  fetched_at      TEXT NOT NULL,
  latest_release  TEXT,
  latest_snapshot TEXT,
  etag            TEXT,
  raw_sha1        TEXT NOT NULL
) STRICT;

-- 清单里的每个版本；精确 ID 校验与“相近版本”提示都查这里
CREATE TABLE IF NOT EXISTS manifest_versions (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL,
  url              TEXT NOT NULL,
  time             TEXT NOT NULL,
  release_time     TEXT NOT NULL,
  sha1             TEXT NOT NULL,
  compliance_level INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS ix_manifest_versions_release
  ON manifest_versions(release_time DESC);

-- 已抓取详情的版本（client.jar / asset index 元数据）
CREATE TABLE IF NOT EXISTS versions (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL,
  release_time     TEXT NOT NULL,
  meta_url         TEXT NOT NULL,
  client_url       TEXT,
  client_sha1      TEXT,
  client_size      INTEGER,
  asset_index_id   TEXT,
  asset_index_url  TEXT,
  asset_index_sha1 TEXT,
  asset_index_size INTEGER,
  metadata_json    TEXT NOT NULL,
  fetched_at       TEXT NOT NULL
) STRICT;

-- 本地缓存文件；rel_path 相对于 data/
CREATE TABLE IF NOT EXISTS version_artifacts (
  version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('version_meta','en_us','zh_cn','asset_index')),
  rel_path   TEXT NOT NULL,
  sha1       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (version_id, kind)
) STRICT;

-- 显式归档的基线（不是“任何抓取过的版本”都自动算基线）
CREATE TABLE IF NOT EXISTS baselines (
  version_id     TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
  en_us_rel_path TEXT NOT NULL,
  zh_cn_rel_path TEXT NOT NULL,
  en_us_sha1     TEXT NOT NULL,
  zh_cn_sha1     TEXT NOT NULL,
  release_time   TEXT NOT NULL,
  archived_at    TEXT NOT NULL,
  archived_by    TEXT,
  note           TEXT
) STRICT;

-- 一轮更新
CREATE TABLE IF NOT EXISTS runs (
  id                  TEXT PRIMARY KEY,
  version_id          TEXT NOT NULL REFERENCES versions(id),
  baseline_version_id TEXT REFERENCES baselines(version_id) ON DELETE SET NULL,
  status              TEXT NOT NULL,
  stats_json          TEXT NOT NULL DEFAULT '{}',
  glossary_revision   INTEGER NOT NULL DEFAULT 0,
  glossary_hash       TEXT NOT NULL DEFAULT '',
  error_json          TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  fetched_at          TEXT,
  diffed_at           TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_runs_version ON runs(version_id, created_at DESC);

-- 本轮读取到的三个已发布文件快照
CREATE TABLE IF NOT EXISTS run_layers (
  run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  layer       TEXT NOT NULL CHECK (layer IN ('main','sfw','sfc')),
  rel_path    TEXT NOT NULL,
  sha1        TEXT NOT NULL,
  entry_count INTEGER NOT NULL,
  loaded_at   TEXT NOT NULL,
  PRIMARY KEY (run_id, layer)
) STRICT;

-- 差异条目；removed 入表但不入队列（queued=0）
CREATE TABLE IF NOT EXISTS diff_entries (
  run_id             TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key                TEXT NOT NULL,
  category           TEXT NOT NULL CHECK (category IN ('new','changed_zh','changed_en','removed','en_only')),
  queued             INTEGER NOT NULL DEFAULT 1 CHECK (queued IN (0,1)),
  en_value           TEXT,
  zh_value           TEXT,
  baseline_en_value  TEXT,
  baseline_zh_value  TEXT,
  main_value         TEXT,
  sfw_value          TEXT,
  sfc_value          TEXT,
  flags_json         TEXT NOT NULL DEFAULT '[]',
  term_status        TEXT NOT NULL DEFAULT 'none'
                     CHECK (term_status IN ('none','hit_untranslated','ok','violation')),
  term_hits_json     TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (run_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_diff_entries_queue
  ON diff_entries(run_id, queued, category);
CREATE INDEX IF NOT EXISTS ix_diff_entries_term
  ON diff_entries(run_id, term_status);

-- 术语表全局计数；revision 任何变更都自增，approved_hash 只随 approved 集合变化
CREATE TABLE IF NOT EXISTS glossary_meta (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  revision      INTEGER NOT NULL DEFAULT 0,
  approved_hash TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS glossary_entries (
  id          TEXT PRIMARY KEY,
  en          TEXT NOT NULL,
  zh_cn       TEXT,
  zh_meme     TEXT NOT NULL,
  sfw         TEXT,
  sfc         TEXT,
  notes       TEXT,
  severity    TEXT NOT NULL DEFAULT 'warn' CHECK (severity IN ('error','warn','info')),
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','deprecated')),
  match_mode  TEXT NOT NULL DEFAULT 'exact',
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  created_by  TEXT,
  updated_at  TEXT NOT NULL,
  updated_by  TEXT,
  approved_at TEXT,
  approved_by TEXT
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS ux_glossary_entries_en_active
  ON glossary_entries(lower(en)) WHERE status <> 'deprecated';
CREATE INDEX IF NOT EXISTS ix_glossary_entries_status
  ON glossary_entries(status);
CREATE INDEX IF NOT EXISTS ix_glossary_entries_updated
  ON glossary_entries(updated_at DESC);

CREATE TABLE IF NOT EXISTS glossary_aliases (
  id           TEXT PRIMARY KEY,
  glossary_id  TEXT NOT NULL REFERENCES glossary_entries(id) ON DELETE CASCADE,
  alias        TEXT NOT NULL,
  match_mode   TEXT NOT NULL DEFAULT 'exact',
  created_at   TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS ux_glossary_aliases_lower
  ON glossary_aliases(lower(alias));
CREATE INDEX IF NOT EXISTS ix_glossary_aliases_entry
  ON glossary_aliases(glossary_id);

-- 术语修订史：永久保留，术语硬删除也不删历史
CREATE TABLE IF NOT EXISTS glossary_revisions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  glossary_id  TEXT NOT NULL,
  revision     INTEGER NOT NULL,
  action       TEXT NOT NULL,
  before_json  TEXT,
  after_json   TEXT,
  actor        TEXT,
  note         TEXT,
  created_at   TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ix_glossary_revisions_entry
  ON glossary_revisions(glossary_id, id DESC);

-- 后台任务（抓取、diff、归档基线）
CREATE TABLE IF NOT EXISTS jobs (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL,
  run_id       TEXT REFERENCES runs(id) ON DELETE SET NULL,
  status       TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  phase        TEXT,
  progress     REAL NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 1),
  message      TEXT,
  payload_json TEXT NOT NULL,
  result_json  TEXT,
  error_json   TEXT,
  created_at   TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_jobs_created ON jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS ix_jobs_status  ON jobs(status);

-- 长期审计：写入、批准、归档、设置变更
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  actor       TEXT,
  action      TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id   TEXT,
  detail_json TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_audit_log_at ON audit_log(at DESC);

INSERT OR IGNORE INTO glossary_meta (id, revision, approved_hash, updated_at)
VALUES (1, 0, '', strftime('%Y-%m-%dT%H:%M:%fZ','now'));

INSERT OR IGNORE INTO settings (key, value, updated_at)
VALUES ('actorName', 'local', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
