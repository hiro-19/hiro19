ALTER TABLE task_poc_state ADD COLUMN refresh_error text NOT NULL DEFAULT '';
ALTER TABLE task_poc_state ADD COLUMN refresh_retry_at timestamptz;
ALTER TABLE task_poc_state ADD COLUMN refresh_failures integer NOT NULL DEFAULT 0;
