CREATE TABLE IF NOT EXISTS android_test_items (
  task_id     bigint NOT NULL,
  intent_id   bigint NOT NULL DEFAULT 0,
  key         text NOT NULL,
  title       text NOT NULL,
  status      text NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending','executed','skipped','blocked','failed')),
  detail      text,
  evidence    text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, intent_id, key)
);
