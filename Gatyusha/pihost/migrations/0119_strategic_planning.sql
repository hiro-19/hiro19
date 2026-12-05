CREATE TABLE strategic_settings(id boolean PRIMARY KEY DEFAULT true CHECK(id),config jsonb NOT NULL,revision bigint NOT NULL DEFAULT 1);
CREATE TABLE task_strategy_state(task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,enabled boolean NOT NULL DEFAULT true,score_revision text NOT NULL DEFAULT '',score_updated_at timestamptz);
CREATE TABLE task_planning_roles(
 task_id bigint REFERENCES tasks(id) ON DELETE CASCADE,role text NOT NULL CHECK(role IN('business_logic','counter_planner')),
 state text NOT NULL DEFAULT 'waiting',revision text NOT NULL DEFAULT '',rounds int NOT NULL DEFAULT 0,token text,
 lease_until timestamptz,next_at timestamptz NOT NULL DEFAULT now(),last_error text NOT NULL DEFAULT '',review jsonb NOT NULL DEFAULT '{}',updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(task_id,role));
CREATE TABLE strategy_reviews(id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,role text NOT NULL,round_token text NOT NULL,phase text NOT NULL,body jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX strategy_reviews_task ON strategy_reviews(task_id,id DESC);
CREATE TABLE business_logic_scenarios(id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,system_id bigint NOT NULL REFERENCES business_systems(id),scenario_key text NOT NULL,title text NOT NULL,hypothesis text NOT NULL,invariant text NOT NULL,actors jsonb NOT NULL,steps jsonb NOT NULL,preconditions jsonb NOT NULL DEFAULT '[]',basis_fact_ids bigint[] NOT NULL DEFAULT '{}',state text NOT NULL DEFAULT 'hypothesis',review text NOT NULL DEFAULT '',updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(task_id,system_id,scenario_key));
CREATE TABLE exploration_scores(task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,node_id bigint PRIMARY KEY REFERENCES exploration_nodes(id) ON DELETE CASCADE,score smallint NOT NULL CHECK(score BETWEEN 0 AND 100),previous_score smallint,delta smallint NOT NULL DEFAULT 0,revision text NOT NULL,details jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX exploration_scores_task ON exploration_scores(task_id,node_id);
CREATE TABLE exploration_score_history(id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,node_id bigint NOT NULL REFERENCES exploration_nodes(id) ON DELETE CASCADE,score smallint NOT NULL,previous_score smallint,revision text NOT NULL,details jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX exploration_score_history_node ON exploration_score_history(task_id,node_id,id DESC);
CREATE TABLE strategy_dispatch(node_id bigint PRIMARY KEY REFERENCES exploration_nodes(id) ON DELETE CASCADE,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,source_role text NOT NULL,estimated_seconds int NOT NULL DEFAULT 60,claimed_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,charged_seconds numeric NOT NULL DEFAULT 0);
CREATE INDEX strategy_dispatch_cost ON strategy_dispatch(task_id,source_role,claimed_at);
INSERT INTO agents(key,name,description,role,builtin,enabled,max_turns,run_seconds) VALUES
 ('business_logic','业务逻辑研究员','依据业务模型和实际证据维护长链路假设，分阶段派单并复盘。','assistant',true,true,8,75),
 ('counter_planner','反向探索规划师','独立提出假设，挑战已有覆盖与否定结论，派发差异化检查。','assistant',true,true,8,75)
 ON CONFLICT(key) DO NOTHING;
-- Explicitly grant only read/context and queue tools; no probe, goal completion or global-control grants.
UPDATE tools SET agents=(SELECT jsonb_agg(DISTINCT v) FROM jsonb_array_elements(agents||'["business_logic","counter_planner"]'::jsonb) v) WHERE key IN('add_intent','list_facts','node_detail','list_assets','asset_neighbors','search_experience','api_model_read','list_business_models') AND NOT agents @> '["business_logic","counter_planner"]'::jsonb;
