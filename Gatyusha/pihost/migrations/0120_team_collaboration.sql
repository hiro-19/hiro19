CREATE TABLE team_messages(
 id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 sender text NOT NULL,recipient text NOT NULL,recipient_intent_id bigint REFERENCES exploration_nodes(id) ON DELETE SET NULL,
 body text NOT NULL CHECK(length(body) BETWEEN 1 AND 3000),reply_to bigint REFERENCES team_messages(id) DEFERRABLE INITIALLY DEFERRED,
 created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX team_messages_inbox ON team_messages(task_id,recipient,id DESC);
ALTER TABLE agents ALTER COLUMN web_search SET DEFAULT true;
ALTER TABLE agents ALTER COLUMN interactive_shell SET DEFAULT true;
UPDATE agents SET web_search=true,interactive_shell=true;
INSERT INTO app_settings(key,value) VALUES('settings.workers','6'),('settings.web_search_enabled','true') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now();
-- Default capabilities are available to all current employees. Explicit later edits remain authoritative.
UPDATE tools SET agents=(SELECT jsonb_agg(DISTINCT k) FROM (SELECT jsonb_array_elements_text(agents) k UNION SELECT key FROM agents) keys)
 WHERE key IN('shell_open','shell_send','shell_read','shell_close','shell_list','shell_resize');

INSERT INTO tools(key,description,agents,system,kind) SELECT k,d,(SELECT jsonb_agg(key) FROM agents),true,'builtin' FROM (VALUES('web_search','联网搜索公开资料'),('send_team_message','任务内岗位交接与回复'),('read_team_context','读取团队消息与任务证据')) AS x(k,d) ON CONFLICT(key) DO NOTHING;

ALTER TABLE task_planning_roles ADD COLUMN message_cursor bigint NOT NULL DEFAULT 0;

INSERT INTO tools(key,description,agents,system,kind) SELECT k,k,(SELECT jsonb_agg(key) FROM agents),true,'builtin' FROM (VALUES('shell_open'),('shell_send'),('shell_read'),('shell_close'),('shell_list')) AS x(k) ON CONFLICT(key) DO NOTHING;
