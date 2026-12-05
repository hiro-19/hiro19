-- 0012_intercept.sql — F17 拦截规则 + F19 审批记录。
-- 规则顺序即优先级；审批绑定 tool_call（B06 tool_approvals 已建）。

CREATE TABLE IF NOT EXISTS intercept_rules (
  id            BIGSERIAL PRIMARY KEY,
  priority      INTEGER NOT NULL DEFAULT 0,
  tool_pattern  TEXT NOT NULL,
  param_pattern TEXT NOT NULL DEFAULT '',
  action        TEXT NOT NULL DEFAULT 'allow',  -- allow | block | ask
  reason        TEXT NOT NULL DEFAULT '',
  judge_profile_id BIGINT REFERENCES llm_profiles(id) ON DELETE SET NULL,
  timeout_action TEXT NOT NULL DEFAULT 'deny', -- judge/审批超时动作
  enabled       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
