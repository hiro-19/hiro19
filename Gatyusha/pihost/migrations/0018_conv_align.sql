-- 0018_conv_align.sql — 会话字段、活动归属与探索节点所有者。
--
-- 差异记录（B03-table-mapping.md 同步）：
-- - conversations.pinned(bool) 是目标侧历史偏差 → 对齐 pinned_at TIMESTAMPTZ（bool 数据搬迁后删除）
-- - conversation_activities 补充执行者、工具调用与缓存用量字段；
--   ts 改名 created_at；seq 保留为目标内部排序键

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;
UPDATE conversations SET pinned_at = now() WHERE pinned = TRUE AND pinned_at IS NULL;
ALTER TABLE conversations DROP COLUMN IF EXISTS pinned;

ALTER TABLE conversation_activities ADD COLUMN IF NOT EXISTS worker TEXT;
ALTER TABLE conversation_activities ADD COLUMN IF NOT EXISTS tool TEXT;
ALTER TABLE conversation_activities ADD COLUMN IF NOT EXISTS tool_use_id TEXT;
ALTER TABLE conversation_activities ADD COLUMN IF NOT EXISTS cache_read_tokens INTEGER;
ALTER TABLE conversation_activities ADD COLUMN IF NOT EXISTS cache_write_tokens INTEGER;
ALTER TABLE conversation_activities RENAME COLUMN ts TO created_at;

-- exploration_nodes.owner
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS owner TEXT;
ALTER TABLE exploration_nodes ADD COLUMN IF NOT EXISTS blocked_reason TEXT;
