-- Preserve exact node receipts while keeping JSONB display values representable.
ALTER TABLE android_outbox ADD COLUMN IF NOT EXISTS result_encoding jsonb;
ALTER TABLE android_operations ADD COLUMN IF NOT EXISTS result_encoding jsonb;
