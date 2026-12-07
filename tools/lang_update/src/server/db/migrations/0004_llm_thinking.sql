-- DeepSeek 思考模式默认关闭：翻译批量任务只需要 JSON，思维链既费钱又容易挤占输出。
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('llm.thinking', 'disabled', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
