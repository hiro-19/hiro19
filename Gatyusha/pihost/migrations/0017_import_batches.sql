-- 0017_import_batches.sql — P5 导入批次与源→目标 ID 映射（owner 第五轮验收要求）。
-- 归属判定只允许 import_id_map 显式记录；回滚按批次 + 外键序删除，禁止名称/时间/模糊匹配。

CREATE TABLE IF NOT EXISTS import_batches (
  id          BIGSERIAL PRIMARY KEY,
  source_label TEXT NOT NULL,           -- 源标识
  status      TEXT NOT NULL DEFAULT 'active',  -- active | rolled_back
  counts      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_label)
);

CREATE TABLE IF NOT EXISTS import_id_map (
  id          BIGSERIAL PRIMARY KEY,
  batch_id    BIGINT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  table_name  TEXT NOT NULL,            -- tasks | explorations | exploration_nodes | assets | findings | conversations | conversation_activities
  src_id      TEXT NOT NULL,            -- 源库主键（文本化，兼容 bigint/text）
  dst_id      TEXT NOT NULL,            -- 目标库主键
  UNIQUE (table_name, src_id, batch_id)
);
CREATE INDEX IF NOT EXISTS import_id_map_batch_idx ON import_id_map (batch_id, table_name);
