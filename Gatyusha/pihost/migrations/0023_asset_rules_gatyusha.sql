-- asset_intercept_rules 字段：kind/pattern/note/builtin。
ALTER TABLE asset_intercept_rules ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT '';
ALTER TABLE asset_intercept_rules ADD COLUMN IF NOT EXISTS pattern TEXT NOT NULL DEFAULT '';
ALTER TABLE asset_intercept_rules ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT '';
ALTER TABLE asset_intercept_rules ADD COLUMN IF NOT EXISTS builtin BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE asset_intercept_rules ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
-- 拷贝旧列值
UPDATE asset_intercept_rules SET kind = scope_kind, pattern = value WHERE kind = '';
ALTER TABLE task_intercept_rules ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT '';
ALTER TABLE task_intercept_rules ADD COLUMN IF NOT EXISTS pattern TEXT NOT NULL DEFAULT '';
UPDATE task_intercept_rules SET kind = scope_kind, pattern = value WHERE kind = '';
