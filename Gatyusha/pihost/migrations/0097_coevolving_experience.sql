CREATE TABLE experience_settings (
 id boolean PRIMARY KEY DEFAULT true CHECK(id), enabled boolean NOT NULL DEFAULT true,
 retrieval_limit integer NOT NULL DEFAULT 3 CHECK(retrieval_limit BETWEEN 1 AND 5)
);
INSERT INTO experience_settings(id) VALUES(true);

CREATE TABLE experience_entries (
 id bigserial PRIMARY KEY, source_task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 source_intent_id bigint, source_finding_id bigint, source_version bigint,
 source_kind text NOT NULL CHECK(source_kind IN('verification','worker')),
 method_key text NOT NULL, revision integer NOT NULL DEFAULT 1,
 scope text NOT NULL DEFAULT 'application' CHECK(scope IN('application','general')),
 company_id bigint, application_roots text[] NOT NULL DEFAULT '{}',
 title text NOT NULL, tags text[] NOT NULL DEFAULT '{}',
 prerequisites text NOT NULL, steps jsonb NOT NULL, success_condition text NOT NULL,
 failure_condition text NOT NULL, auth_context text NOT NULL DEFAULT 'any'
  CHECK(auth_context IN('any','anonymous','authenticated')),
 evidence_ids jsonb NOT NULL DEFAULT '[]', source_snapshot jsonb NOT NULL DEFAULT '{}',
 state text NOT NULL DEFAULT 'candidate' CHECK(state IN('candidate','ready','stale','disabled','needs_review')),
 validation_note text NOT NULL DEFAULT '待任务结束及独立复核证据',
 expires_at timestamptz NOT NULL DEFAULT now()+interval '180 days',
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(source_task_id,method_key)
);
CREATE INDEX experience_retrieval ON experience_entries(state,scope,updated_at DESC);
CREATE INDEX experience_tags ON experience_entries USING gin(tags);
CREATE INDEX experience_source_finding ON experience_entries(source_finding_id) WHERE source_finding_id IS NOT NULL;

CREATE TABLE experience_deliveries (
 id bigserial PRIMARY KEY, task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 intent_id bigint NOT NULL DEFAULT 0, stage text NOT NULL,
 entry_id bigint NOT NULL REFERENCES experience_entries(id) ON DELETE CASCADE,
 entry_revision integer NOT NULL, match_reasons jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(task_id,intent_id,entry_id,entry_revision)
);
CREATE TABLE experience_uses (
 id bigserial PRIMARY KEY, task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 intent_id bigint NOT NULL, entry_id bigint NOT NULL REFERENCES experience_entries(id) ON DELETE CASCADE,
 entry_revision integer NOT NULL, applicability_fact_id bigint NOT NULL,
 plan text NOT NULL, outcome text NOT NULL DEFAULT 'unassessed'
  CHECK(outcome IN('unassessed','helpful','not_applicable','inconclusive','contradicted')),
 result_evidence_ids jsonb NOT NULL DEFAULT '[]', result_roles jsonb NOT NULL DEFAULT '{}', feedback text NOT NULL DEFAULT '',
 adopted_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
 UNIQUE(task_id,intent_id,entry_id,entry_revision)
);
CREATE INDEX experience_use_owner ON experience_uses(task_id,intent_id);
CREATE INDEX experience_use_entry ON experience_uses(entry_id,outcome,task_id);

CREATE TABLE experience_jobs (
 task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','done','failed')),
 attempts integer NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(),
 error text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX experience_queued_jobs ON experience_jobs(available_at,updated_at) WHERE state='queued';
CREATE FUNCTION queue_task_experience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('gatyusha.finding_report_restore',true)='on' THEN RETURN NEW; END IF;
 IF NEW.deleted_at IS NOT NULL THEN
  UPDATE experience_entries SET state='stale',updated_at=now() WHERE source_task_id=NEW.id AND state<>'disabled';
 ELSIF NEW.kind='pentest' AND NEW.status IN('done','failed','timeout') AND NEW.status IS DISTINCT FROM OLD.status THEN
  INSERT INTO experience_jobs(task_id) VALUES(NEW.id)
   ON CONFLICT(task_id) DO UPDATE SET state='queued',attempts=0,error='',available_at=now(),updated_at=now();
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER task_experience_terminal AFTER UPDATE OF status,deleted_at ON tasks
 FOR EACH ROW EXECUTE FUNCTION queue_task_experience();

CREATE FUNCTION invalidate_source_experience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('gatyusha.finding_report_restore',true)='on' THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='exploration_nodes' THEN
  IF NEW.assessment_state<>'active' OR NEW.content_version<>OLD.content_version THEN
   UPDATE experience_entries SET state='stale',updated_at=now()
    WHERE source_task_id=NEW.task_id AND evidence_ids @> jsonb_build_array(NEW.id) AND state<>'disabled';
  END IF;
 ELSE
  IF NEW.evidence_version<>OLD.evidence_version OR NEW.verification_status<>'verified' THEN
   UPDATE experience_entries SET state='stale',updated_at=now()
    WHERE source_finding_id=NEW.id AND state<>'disabled';
  END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER experience_fact_invalidated AFTER UPDATE OF assessment_state,content_version ON exploration_nodes
 FOR EACH ROW EXECUTE FUNCTION invalidate_source_experience();
CREATE TRIGGER experience_finding_invalidated AFTER UPDATE OF evidence_version,verification_status ON findings
 FOR EACH ROW EXECUTE FUNCTION invalidate_source_experience();

-- Existing terminal tasks use the same evidence threshold as new tasks.
INSERT INTO experience_jobs(task_id)
 SELECT t.id FROM tasks t WHERE t.kind='pentest' AND t.status IN('done','failed','timeout')
 AND t.deleted_at IS NULL AND NOT t.archived AND EXISTS(
  SELECT 1 FROM findings f JOIN finding_verifications v ON v.finding_id=f.id AND v.evidence_version=f.evidence_version
  WHERE f.task_id=t.id AND f.verification_status='verified' AND v.state='verified')
 ON CONFLICT DO NOTHING;
