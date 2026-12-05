-- Rename shipped display labels while preserving custom names and agent keys.
WITH labels(key, previous_name, display_name) AS (VALUES
  ('goals', '目标拆解', '目标分析师'),
  ('planner', '规划', '探索策略师'),
  ('mainagent', '主', '任务协调员'),
  ('worker', '执行', '安全测试工程师'),
  ('auto', 'Auto', '平台助理'),
  ('pentest', '渗透测试', '独立安全研究员'),
  ('reporter', '报告撰写', '安全报告专员'),
  ('retester', '漏洞复测', '漏洞复核员'),
  ('modeler', '业务建模', '业务分析师')
)
UPDATE agents AS a SET name = labels.display_name
FROM labels
WHERE a.key = labels.key AND a.name = labels.previous_name;
