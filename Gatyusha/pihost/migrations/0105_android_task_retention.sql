-- Device ownership survives execution suspension; only explicit release/terminal cleanup destroys it.
ALTER TABLE android_sessions ADD COLUMN pause_retained boolean NOT NULL DEFAULT false;
ALTER TABLE android_sessions ADD COLUMN retained_at timestamptz;
ALTER TABLE android_sessions ADD COLUMN resume_operation_id uuid;
ALTER TABLE android_sessions ADD COLUMN restore_artifact_id uuid;
UPDATE android_sessions s SET pause_retained=true,retained_at=now()
 FROM tasks t WHERE t.id=s.task_id AND t.deleted_at IS NULL AND t.status IN('created','running','paused')
 AND t.paused AND s.state IN('starting','running','paused','recovering');
