-- 裁决级覆盖层：允许单个 key 显式指定 sfw/sfc，而不是只能靠术语/安全词派生。
-- NULL = 未设置（保留已发布值，否则自动派生）；非空 = 本轮写回的显式覆盖。
ALTER TABLE review_decisions ADD COLUMN sfw_value TEXT;
ALTER TABLE review_decisions ADD COLUMN sfc_value TEXT;
