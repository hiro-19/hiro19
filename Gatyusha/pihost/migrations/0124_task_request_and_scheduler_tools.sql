-- The host records the actual human request separately from a model-authored goal.
-- Legacy tasks intentionally remain NULL rather than acquiring invented provenance.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS original_request jsonb;

INSERT INTO tools(key,description,schema,agents,enabled,system,kind)
VALUES
 ('resume_intent','接续本任务未完成意图并保留检查点；不自动恢复暂停或终态任务。','{}'::jsonb,'["planner","mainagent"]'::jsonb,true,true,'builtin'),
 ('stop_queued_intent','明确处置尚未认领的排队工作，保留停止理由和未完成复审。','{}'::jsonb,'["planner","mainagent"]'::jsonb,true,true,'builtin'),
 ('resolve_follow_up','以本任务实际证据解决待跟进问题。','{}'::jsonb,'["planner","mainagent"]'::jsonb,true,true,'builtin'),
 ('confirm_completion_review','只确认宿主在本轮提供的结案复审，逐项处置未完成工作。','{}'::jsonb,'["planner"]'::jsonb,true,true,'builtin')
ON CONFLICT(key) DO NOTHING;
