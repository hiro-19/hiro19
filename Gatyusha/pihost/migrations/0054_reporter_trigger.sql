-- Restore the missing finding -> reporter execution edge exactly once.
-- An intentionally deleted/disabled trigger is preserved on later restarts.
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM app_settings WHERE key='reporter_trigger_seed_pihost_v1' AND value='true') THEN
  IF EXISTS(SELECT 1 FROM agents WHERE key='reporter') AND NOT EXISTS(SELECT 1 FROM agent_triggers WHERE agent_key='reporter') THEN
   UPDATE agents SET builtin=FALSE,trigger_run_mode='parallel',trigger_merge_mode='none',trigger_max_parallel=5 WHERE key='reporter';
   UPDATE tools SET agents=agents||'"reporter"'::jsonb WHERE key IN('update_finding_report','get_task_node_detail','list_task_findings','get_task_worker_trace','list_task_worker_traces','search_task_worker_traces','get_task_graph','get_finding_traffic') AND NOT agents @> '["reporter"]'::jsonb;
   INSERT INTO agent_triggers(agent_key,enabled,on_tool_call,tool_names,tool_call_message)
   VALUES('reporter',TRUE,TRUE,'["report_finding"]','刚有一个漏洞被 report_finding 登记。读取返回 JSON 的 finding_id（漏洞记录 ID）和 finding_node_id（探索节点 ID），用 get_task_node_detail 读取该节点，再用 get_finding_traffic(finding_id) 读取证据清单及 version（空清单正常）。基于原始证据与执行记录撰写包含概述、影响、复现步骤、证据、PoC、根因及修复建议的中文 Markdown 报告。不得补造证据或重新攻击目标。最后调用 update_finding_report(finding_id=finding_node_id,report,evidence_version=实际读取版本) 保存；不要混用两个编号。');
  END IF;
  INSERT INTO app_settings(key,value) VALUES('reporter_trigger_seed_pihost_v1','true') ON CONFLICT(key) DO UPDATE SET value='true';
 END IF;
END $$;
