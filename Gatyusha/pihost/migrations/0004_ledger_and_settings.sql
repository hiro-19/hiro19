-- 0004：事件账本幂等补写 + app_settings KV（鉴权与 F21 系统配置共用，
-- 统一 settings 键值配置表。

CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- DLQ 补写幂等：唯一 event_uid，ON CONFLICT DO NOTHING
ALTER TABLE business_events ADD COLUMN IF NOT EXISTS event_uid TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS business_events_uid_idx ON business_events (event_uid);
ALTER TABLE business_events ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'session';
