-- 0003_toolgate.sql — B06 工具/审批门持久层。
-- 执行顺序铁律（RUNBOOK §2）：可见性 → 参数校验 → 拦截策略 → 人工审批 → 执行 → 审计。
-- 审批绑定 run/tool_call，重启后状态明确（pending/Approved/executed/denied/timeout/cancelled），
-- 批准后至多执行一次（executor 用 executed 标记做幂等）。

CREATE TABLE IF NOT EXISTS tool_calls (
  id            BIGSERIAL PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  business_kind TEXT NOT NULL,
  business_id   TEXT NOT NULL,
  run_id        TEXT,
  tool_key      TEXT NOT NULL,
  params        JSONB NOT NULL DEFAULT '{}'::jsonb,
  result        JSONB,
  is_error      BOOLEAN NOT NULL DEFAULT FALSE,
  error_text    TEXT,
  approval_id   BIGINT
);

CREATE INDEX IF NOT EXISTS tool_calls_business_idx
  ON tool_calls (business_kind, business_id, id);

CREATE TABLE IF NOT EXISTS tool_approvals (
  id            BIGSERIAL PRIMARY KEY,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now(),
  tool_call_id  BIGINT NOT NULL REFERENCES tool_calls(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','approved','denied','timeout','cancelled','executed')),
  reason        TEXT,
  decided_at    TIMESTAMPTZ,
  decided_by    TEXT
);
