-- 里程碑 2.1：生成稳定性、成本透明、调用明细与可选并发
-- 1) 截断/重试需要可解释的 finish reason；
-- 2) 成本显式区分“官方估算 / 自定义估算 / 未知 / 旧数据”；
-- 3) reasoning 默认关闭、并发可配置；
-- 4) 不修改 llm_cache，保留 M2 已有缓存。

ALTER TABLE llm_batches ADD COLUMN cost_amount REAL;
ALTER TABLE llm_batches ADD COLUMN cost_currency TEXT;
ALTER TABLE llm_batches ADD COLUMN pricing_status TEXT NOT NULL DEFAULT 'legacy_unknown';
ALTER TABLE llm_batches ADD COLUMN pricing_note TEXT;
ALTER TABLE llm_batches ADD COLUMN token_source TEXT;
ALTER TABLE llm_batches ADD COLUMN retry_of TEXT;
ALTER TABLE llm_batches ADD COLUMN superseded_by TEXT;
ALTER TABLE llm_batches ADD COLUMN reserved_usd REAL NOT NULL DEFAULT 0;

UPDATE llm_batches SET cost_amount = usd;
UPDATE llm_batches SET cost_currency = currency;
UPDATE llm_batches SET pricing_status = CASE
  WHEN usd IS NULL THEN 'legacy_unknown'
  ELSE 'legacy_estimate'
END;
UPDATE llm_batches SET token_source = CASE
  WHEN input_tokens IS NULL AND output_tokens IS NULL THEN 'legacy'
  ELSE 'usage'
END;

ALTER TABLE llm_attempts ADD COLUMN pricing_status TEXT NOT NULL DEFAULT 'legacy_unknown';
ALTER TABLE llm_attempts ADD COLUMN token_source TEXT;
ALTER TABLE llm_attempts ADD COLUMN finish_reason TEXT;
ALTER TABLE llm_attempts ADD COLUMN incomplete_reason TEXT;

UPDATE llm_attempts SET pricing_status = CASE
  WHEN cost IS NULL THEN 'legacy_unknown'
  ELSE 'legacy_estimate'
END;
UPDATE llm_attempts SET token_source = CASE
  WHEN input_tokens IS NULL AND output_tokens IS NULL THEN 'legacy'
  ELSE 'usage'
END;

-- 记录端点拒绝 reasoning 参数，避免每个批次都重复撞 400。
ALTER TABLE llm_capabilities ADD COLUMN reasoning_unsupported INTEGER NOT NULL DEFAULT 0
  CHECK (reasoning_unsupported IN (0,1));

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('llm.concurrency', '1', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.reasoningEffort', 'off', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
