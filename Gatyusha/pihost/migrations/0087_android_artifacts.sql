CREATE TABLE IF NOT EXISTS android_artifact_tokens (
  token       text PRIMARY KEY,
  path        text NOT NULL,
  sha256      text NOT NULL,
  size        bigint NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS android_artifact_tokens_expiry ON android_artifact_tokens(expires_at);
