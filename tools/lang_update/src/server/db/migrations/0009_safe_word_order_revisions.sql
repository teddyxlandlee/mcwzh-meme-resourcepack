-- 安全词顺序模式（auto / manual）与手动排序的追溯。
CREATE TABLE IF NOT EXISTS safe_word_order_revisions (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  mode               TEXT NOT NULL CHECK (mode IN ('auto', 'manual')),
  before_mode        TEXT CHECK (before_mode IN ('auto', 'manual')),
  order_json         TEXT NOT NULL,
  before_order_json  TEXT,
  actor              TEXT NOT NULL,
  note               TEXT,
  created_at         TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ix_safe_word_order_revisions_created
  ON safe_word_order_revisions(created_at DESC);
