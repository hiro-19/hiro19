-- P3: node/connector reverse channel (HTTP RPC fallback before WSS) + command outbox.
ALTER TABLE android_nodes ADD COLUMN IF NOT EXISTS connection_epoch bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS android_outbox (
  id          uuid PRIMARY KEY,
  node_id     uuid NOT NULL REFERENCES android_nodes(id) ON DELETE CASCADE,
  device_id   uuid REFERENCES android_devices(id) ON DELETE CASCADE,
  session_id  uuid REFERENCES android_sessions(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  state       text NOT NULL DEFAULT 'pending'
              CHECK (state IN ('pending','delivered','acked','failed','expired')),
  attempts    int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS android_outbox_pending ON android_outbox(node_id, state, created_at);
