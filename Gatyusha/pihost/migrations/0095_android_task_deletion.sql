-- Idempotency metadata belongs to its task and must not prevent deletion.
ALTER TABLE android_apk_task_requests DROP CONSTRAINT IF EXISTS android_apk_task_requests_task_id_fkey;
ALTER TABLE android_apk_task_requests ADD CONSTRAINT android_apk_task_requests_task_id_fkey
 FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE;
-- File erasure survives a process crash after the database rows are removed.
CREATE TABLE IF NOT EXISTS android_task_file_cleanup (
 artifact_id uuid PRIMARY KEY,
 task_id bigint NOT NULL,
 last_error text,
 created_at timestamptz NOT NULL DEFAULT now()
);
