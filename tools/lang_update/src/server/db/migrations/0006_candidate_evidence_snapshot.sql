-- 旁证快照：候选不再只存模型引用的 key，也存生成时提供给模型的值与“为什么是这几条”。
-- 旧候选保持空数组，界面会退回到“点击查当前已发布值”。
ALTER TABLE candidates ADD COLUMN evidence_refs_json TEXT NOT NULL DEFAULT '[]';
