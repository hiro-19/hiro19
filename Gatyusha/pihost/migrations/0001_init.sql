-- 0001_init.sql — B01 骨架最小持久层。
-- business_events 是 B07 持久事件账本的起点：SSE 按 (business_kind,
-- business_id, seq) cursor 重放；Pi JSONL 会话不作为唯一业务账本。
-- pi_session_map 是 B04 的 Pi session ↔ 业务对象映射起点。
-- 完整数据字典在 B03 落地后继续扩展本目录。

CREATE TABLE IF NOT EXISTS business_events (
  seq           BIGSERIAL PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  business_kind TEXT NOT NULL,
  business_id   TEXT NOT NULL,
  event_type    TEXT NOT NULL,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS business_events_cursor_idx
  ON business_events (business_kind, business_id, seq);

CREATE TABLE IF NOT EXISTS pi_session_map (
  id            BIGSERIAL PRIMARY KEY,
  pi_session_id TEXT NOT NULL UNIQUE,
  business_kind TEXT NOT NULL,
  business_id   TEXT NOT NULL,
  work_dir      TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (business_kind, business_id)
);
