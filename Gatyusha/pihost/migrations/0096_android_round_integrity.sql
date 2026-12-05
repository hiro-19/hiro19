ALTER TABLE android_test_items ADD COLUMN IF NOT EXISTS evidence_kinds jsonb NOT NULL DEFAULT '[]';
ALTER TABLE android_test_items ADD COLUMN IF NOT EXISTS evidence_refs jsonb NOT NULL DEFAULT '[]';
CREATE TABLE IF NOT EXISTS android_apk_validations (
 task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 intent_id bigint NOT NULL REFERENCES exploration_nodes(id) ON DELETE CASCADE,
 artifact_id uuid NOT NULL REFERENCES android_artifacts(id) ON DELETE CASCADE,
 sha256 text NOT NULL,
 verified_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(task_id,intent_id,artifact_id)
);
CREATE TABLE IF NOT EXISTS android_task_state (
 task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 completion_requested boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL DEFAULT now()
);

UPDATE tools SET agents=agents || '["planner","goals"]'::jsonb WHERE key='android_capabilities' AND NOT agents @> '["planner","goals"]'::jsonb;
