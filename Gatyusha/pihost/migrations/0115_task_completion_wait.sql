CREATE TABLE task_completion_wait (
 task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 started_at timestamptz NOT NULL DEFAULT now(),
 blockers jsonb NOT NULL
);
