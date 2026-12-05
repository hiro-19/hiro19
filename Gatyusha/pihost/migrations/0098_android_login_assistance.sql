ALTER TABLE android_sessions ADD COLUMN login_preserved boolean NOT NULL DEFAULT false;
CREATE TABLE android_login_assistance (
 task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 session_id uuid NOT NULL REFERENCES android_sessions(id) ON DELETE CASCADE,
 revision uuid NOT NULL,
 state text NOT NULL CHECK(state IN('pausing','active','resuming','resumed','completed','cancelled')),
 request_key uuid NOT NULL,
 remaining_ms bigint,
 paused_children jsonb NOT NULL DEFAULT '[]',
 execution_drained boolean NOT NULL DEFAULT false,
 resume_dispatched boolean NOT NULL DEFAULT false,
 control_revision bigint NOT NULL,
 operation_id uuid,
 planner_delivered_revision uuid,
 started_at timestamptz NOT NULL DEFAULT now(),
 confirmed_at timestamptz,
 updated_at timestamptz NOT NULL DEFAULT now(),
 last_error text
);
