-- Deployment may build this index CONCURRENTLY before applying the migration.
CREATE INDEX IF NOT EXISTS business_events_cold_seq_idx ON business_events(seq)
 WHERE event_type='message_update' AND cold_archive_id IS NULL;
