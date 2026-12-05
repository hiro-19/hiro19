-- Durable execution, scoped artifacts and recoverable cleanup. Do not rewrite 0073-0079.
ALTER TABLE android_nodes ADD COLUMN IF NOT EXISTS instance_id text;
ALTER TABLE android_test_items ADD COLUMN IF NOT EXISTS required boolean NOT NULL DEFAULT true;
ALTER TABLE android_device_requests DROP CONSTRAINT IF EXISTS android_device_requests_state_check;
ALTER TABLE android_device_requests ADD CONSTRAINT android_device_requests_state_check
 CHECK(state IN ('waiting_device','queued','starting','granted','cancelling','completed','cancelled','expired','failed'));
ALTER TABLE android_sessions ADD COLUMN IF NOT EXISTS actor_key text;
ALTER TABLE android_sessions ADD COLUMN IF NOT EXISTS host_generation text;
ALTER TABLE android_sessions ADD COLUMN IF NOT EXISTS cleanup_result jsonb;
ALTER TABLE android_sessions ADD COLUMN IF NOT EXISTS control_confirmed_revision bigint NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS android_runtime_settings(scope_key text PRIMARY KEY,revision bigint NOT NULL DEFAULT 1,settings jsonb NOT NULL DEFAULT '{}');
INSERT INTO android_runtime_settings(scope_key) VALUES('deployment') ON CONFLICT DO NOTHING;
UPDATE android_sessions s SET actor_key=r.actor_key FROM android_device_requests r
 WHERE s.request_id=r.id AND s.actor_key IS NULL;
ALTER TABLE android_outbox ADD COLUMN IF NOT EXISTS operation_id uuid REFERENCES android_operations(id);
ALTER TABLE android_outbox ADD COLUMN IF NOT EXISTS deadline_at timestamptz;
ALTER TABLE android_outbox ADD COLUMN IF NOT EXISTS completed_at timestamptz;
ALTER TABLE android_outbox DROP CONSTRAINT IF EXISTS android_outbox_state_check;
ALTER TABLE android_outbox ADD CONSTRAINT android_outbox_state_check
 CHECK(state IN ('pending','delivered','acked','failed','expired','cancelled','unknown_outcome'));
CREATE UNIQUE INDEX IF NOT EXISTS android_outbox_operation ON android_outbox(operation_id) WHERE operation_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS android_cleanup_jobs (
 session_id uuid PRIMARY KEY REFERENCES android_sessions(id),
 device_id uuid NOT NULL REFERENCES android_devices(id),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','blocked','completed')),
 reason text NOT NULL,
 attempts int NOT NULL DEFAULT 0,
 next_attempt_at timestamptz NOT NULL DEFAULT now(),
 last_error text,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS android_artifacts (
 id uuid PRIMARY KEY,
 task_id bigint NOT NULL,
 intent_id bigint NOT NULL,
 session_id uuid REFERENCES android_sessions(id),
 operation_id uuid REFERENCES android_operations(id),
 device_id uuid REFERENCES android_devices(id),
 runtime_generation int,
 kind text NOT NULL,
 mime text NOT NULL,
 path text NOT NULL,
 sha256 text NOT NULL,
 size bigint NOT NULL,
 metadata jsonb NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS android_artifacts_task ON android_artifacts(task_id,created_at,id);
CREATE UNIQUE INDEX IF NOT EXISTS android_artifact_apk_content ON android_artifacts(task_id,sha256) WHERE kind='apk';
ALTER TABLE android_artifact_tokens ADD COLUMN IF NOT EXISTS task_id bigint;
ALTER TABLE android_artifact_tokens ADD COLUMN IF NOT EXISTS session_id uuid;
ALTER TABLE android_artifact_tokens ADD COLUMN IF NOT EXISTS node_id uuid;
ALTER TABLE android_artifact_tokens ADD COLUMN IF NOT EXISTS artifact_id uuid REFERENCES android_artifacts(id);
ALTER TABLE android_artifact_tokens ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS android_artifact_active_token ON android_artifact_tokens(session_id,artifact_id) WHERE revoked_at IS NULL AND session_id IS NOT NULL AND artifact_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS android_snapshots (
 id uuid PRIMARY KEY,
 artifact_id uuid NOT NULL REFERENCES android_artifacts(id),
 task_id bigint NOT NULL,
 intent_id bigint NOT NULL,
 session_id uuid NOT NULL REFERENCES android_sessions(id),
 device_id uuid NOT NULL REFERENCES android_devices(id),
 runtime_generation int NOT NULL,
 control_revision bigint NOT NULL,
 revision text NOT NULL,
 snapshot jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS android_node_discoveries (
 node_id uuid NOT NULL REFERENCES android_nodes(id),
 serial text NOT NULL,
 identity text NOT NULL,
 descriptor jsonb NOT NULL,
 last_seen_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(node_id,serial)
);
-- Old commands have neither an execution ledger nor a trustworthy deadline. Never replay them.
UPDATE android_outbox SET state='expired',completed_at=now()
 WHERE operation_id IS NULL AND state IN ('pending','delivered');
INSERT INTO android_cleanup_jobs(session_id,device_id,reason)
 SELECT id,device_id,'upgrade_reconciliation' FROM android_sessions
 WHERE state NOT IN ('ended','failed') ON CONFLICT(session_id) DO NOTHING;
