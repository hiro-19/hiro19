-- 0045_reporter_metadata.sql
-- Restore the Gatyusha reporter card text only when it is still blank.
UPDATE agents
SET description='漏洞详细报告撰写：发现漏洞时自动触发，查取证据与执行过程后写 Markdown 报告并回写。', updated_at=now()
WHERE key='reporter' AND coalesce(description,'')='';
