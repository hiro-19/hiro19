-- One-time grants for the Gatyusha methodology bundle. Subsequent startup never
-- regrants a removed binding and never edits operator prompts or MCP grants.
DO $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM app_settings WHERE key='gatyusha_methodology_seed_v1' AND value='true') THEN
  INSERT INTO agent_visibility(agent_key,resource_kind,resource_id)
  SELECT a.key,'skill',v.skill
  FROM (VALUES
   ('auto','gatyusha-task-intake'),('mainagent','gatyusha-task-intake'),
   ('goals','gatyusha-test-plan'),('planner','gatyusha-test-plan'),
   ('worker','gatyusha-test-method'),('pentest','gatyusha-test-method'),
   ('worker','gatyusha-src-review'),('pentest','gatyusha-src-review'),
   ('reporter','gatyusha-finding-report'),('retester','gatyusha-retest')
  ) AS v(agent_key,skill) JOIN agents a ON a.key=v.agent_key
  ON CONFLICT DO NOTHING;
  INSERT INTO app_settings(key,value) VALUES('gatyusha_methodology_seed_v1','true')
  ON CONFLICT(key) DO UPDATE SET value='true';
 END IF;
END $$;
