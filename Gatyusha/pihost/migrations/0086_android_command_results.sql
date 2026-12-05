ALTER TABLE android_outbox ADD COLUMN IF NOT EXISTS result jsonb;
CREATE INDEX IF NOT EXISTS android_outbox_session ON android_outbox(session_id, created_at);
