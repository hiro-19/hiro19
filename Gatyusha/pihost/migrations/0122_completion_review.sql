-- A review challenge is an execution lease, not a durable proof of completion.
-- It is invalidated by changes to the task's decision inputs.
CREATE TABLE task_completion_reviews (
 task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 token uuid NOT NULL,
 revision text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN('pending','confirmed')),
 snapshot jsonb NOT NULL,
 confirmation jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 confirmed_at timestamptz,
 updated_at timestamptz NOT NULL DEFAULT now()
);
