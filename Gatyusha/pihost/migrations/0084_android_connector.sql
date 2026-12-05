-- P3 connector enrollment: one-time codes, credential hash, release metadata.
ALTER TABLE android_nodes ADD COLUMN IF NOT EXISTS credential_hash text;
ALTER TABLE android_nodes ADD COLUMN IF NOT EXISTS platform text;
ALTER TABLE android_nodes ADD COLUMN IF NOT EXISTS arch text;
ALTER TABLE android_nodes ADD COLUMN IF NOT EXISTS version text;

CREATE TABLE IF NOT EXISTS android_connector_enrollments (
  id          uuid PRIMARY KEY,
  code_hash   text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  claimed_by  uuid REFERENCES android_nodes(id) ON DELETE SET NULL,
  state       text NOT NULL DEFAULT 'issued'
              CHECK (state IN ('issued','claimed','expired','revoked')),
  attempts    int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS android_enrollments_state ON android_connector_enrollments(state, expires_at);
