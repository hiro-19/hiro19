-- 0021_scheduler.sql — F12 触发器持久水位。
CREATE TABLE IF NOT EXISTS scheduler_state (
  agent_key     TEXT PRIMARY KEY,
  last_fired_at TIMESTAMPTZ,
  next_fire_at  TIMESTAMPTZ
);
