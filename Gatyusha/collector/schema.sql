CREATE TABLE IF NOT EXISTS gatyusha_report_events (
 event_id uuid PRIMARY KEY, task_id uuid NOT NULL,
 event_type text NOT NULL, source text NOT NULL CHECK(source='github'),
 occurred_at timestamptz NOT NULL, received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 source_ip inet NOT NULL, consent_id uuid NOT NULL, consent_version text NOT NULL,
 payload jsonb NOT NULL, payload_hash text NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '30 days'
);
CREATE INDEX IF NOT EXISTS gatyusha_reports_expiry ON gatyusha_report_events(expires_at);
CREATE INDEX IF NOT EXISTS gatyusha_reports_task ON gatyusha_report_events(task_id,received_at);
