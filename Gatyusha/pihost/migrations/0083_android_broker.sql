-- P2: operation ledger for idempotent device commands (unknown_outcome aware).
CREATE TABLE IF NOT EXISTS android_operations (
  id              uuid PRIMARY KEY,
  session_id      uuid NOT NULL REFERENCES android_sessions(id) ON DELETE RESTRICT,
  device_id       uuid NOT NULL REFERENCES android_devices(id) ON DELETE RESTRICT,
  kind            text NOT NULL,
  actor_type      text NOT NULL CHECK (actor_type IN ('worker','human','admin')),
  actor_id        text NOT NULL,
  idempotency_key text NOT NULL,
  params_hash     text NOT NULL,
  state           text NOT NULL DEFAULT 'accepted'
                  CHECK (state IN ('accepted','dispatched','running','succeeded','failed',
                                   'cancel_requested','cancelled','unknown_outcome')),
  deadline_at     timestamptz,
  fence_epoch     bigint NOT NULL,
  control_revision bigint NOT NULL,
  result_ref      jsonb,
  error_code      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, actor_type, actor_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS android_operations_session ON android_operations(session_id, created_at);
