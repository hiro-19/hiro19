-- Retain the original serialized tool receipt when PostgreSQL cannot store its text.
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS result_encoding jsonb;
