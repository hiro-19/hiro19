-- 0002_tasks.sql — B05 等价任务宿主核心表。
--
-- 任务状态 created/running/paused/done/failed/timeout + 独立 queued/paused 布尔位；
-- 意图 open/running/blocked/exhausted/stopped；领取走 CAS（UPDATE ... WHERE status='open'）。
-- 任务与意图的初始字段；后续版本补充完整结构。

CREATE TABLE IF NOT EXISTS tasks (
  id            BIGSERIAL PRIMARY KEY,
  title         TEXT NOT NULL DEFAULT '',
  goal          TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'created'
                CHECK (status IN ('created','running','paused','done','failed','timeout')),
  queued        BOOLEAN NOT NULL DEFAULT FALSE,
  paused        BOOLEAN NOT NULL DEFAULT FALSE,
  llm_profile   TEXT,
  heartbeat_s   INTEGER NOT NULL DEFAULT 600,   -- 应用层下限 600s（normalizeHeartbeat），历史 DDL 默认值与应用层下限存在 300/600 差异
  deadline_at   TIMESTAMPTZ,
  first_run_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS task_intents (
  id            BIGSERIAL PRIMARY KEY,
  task_id       BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  title         TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','running','blocked','exhausted','stopped','done','failed')),
  priority      INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  claimed_by    TEXT,
  claimed_at    TIMESTAMPTZ,
  heartbeat_at  TIMESTAMPTZ,
  last_error    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS task_intents_claim_idx
  ON task_intents (task_id, status, priority DESC, id);
