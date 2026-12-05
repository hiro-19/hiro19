ALTER TABLE android_connector_enrollments ADD COLUMN IF NOT EXISTS node_kind text NOT NULL DEFAULT 'connector' CHECK(node_kind IN ('connector','platform'));
ALTER TABLE android_image_profiles ADD COLUMN IF NOT EXISTS node_id uuid REFERENCES android_nodes(id);
ALTER TABLE android_image_profiles ADD COLUMN IF NOT EXISTS local_key text;
CREATE UNIQUE INDEX IF NOT EXISTS android_profile_node_key ON android_image_profiles(node_id,local_key);
CREATE TABLE IF NOT EXISTS android_device_jobs (
 id uuid PRIMARY KEY,device_id uuid NOT NULL REFERENCES android_devices(id),node_id uuid NOT NULL REFERENCES android_nodes(id),
 kind text NOT NULL CHECK(kind IN ('create','destroy')),state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivered','succeeded','failed','unknown_outcome')),
 idempotency_key text NOT NULL UNIQUE,params_hash text NOT NULL,payload jsonb NOT NULL,result jsonb,
 deadline_at timestamptz NOT NULL,delivered_at timestamptz,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS android_apk_task_requests (
 idempotency_key uuid PRIMARY KEY,params_hash text NOT NULL,task_id bigint NOT NULL REFERENCES tasks(id),created_at timestamptz NOT NULL DEFAULT now()
);
