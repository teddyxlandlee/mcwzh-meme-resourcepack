-- 安全词的网页编辑与追溯。文件 safe-words.json 仍是运行态来源；
-- 这里记录通过工作台发生的增删改，保留 before/after 快照、经手人与备注。
CREATE TABLE IF NOT EXISTS safe_word_revisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  action      TEXT NOT NULL CHECK (action IN ('create', 'update', 'delete')),
  from_text   TEXT NOT NULL,
  to_text     TEXT,
  before_json TEXT,
  after_json  TEXT,
  actor       TEXT NOT NULL,
  note        TEXT,
  created_at  TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ix_safe_word_revisions_from
  ON safe_word_revisions(from_text, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_safe_word_revisions_to
  ON safe_word_revisions(to_text, created_at DESC);
