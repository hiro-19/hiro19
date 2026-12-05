CREATE TABLE task_freescope_stall_reviews (
  task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  policy_revision integer NOT NULL,
  active_seconds double precision NOT NULL,
  last_active_seconds double precision NOT NULL,
  completed_rounds integer NOT NULL,
  seen_verified_ids bigint[] NOT NULL,
  window_id uuid,
  triggered_at timestamptz,
  triggered_active_seconds integer,
  triggered_rounds integer,
  state text CHECK (state IN ('queued','running','completed','failed')),
  lease_id uuid,
  lease_until timestamptz,
  result text
);
CREATE INDEX task_freescope_stall_review_queue
  ON task_freescope_stall_reviews(triggered_at) WHERE state IN ('queued','running');
