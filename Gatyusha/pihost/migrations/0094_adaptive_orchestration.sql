ALTER TABLE exploration_nodes ADD COLUMN assessment_state text NOT NULL DEFAULT 'active'
 CHECK(assessment_state IN ('active','requires_review','superseded'));
CREATE TABLE task_capabilities(
 id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 kind text NOT NULL,context_key text NOT NULL,scope_url text NOT NULL,principal text NOT NULL DEFAULT '',
 description text NOT NULL,evidence_id bigint NOT NULL REFERENCES exploration_nodes(id),
 source_intent_id bigint NOT NULL REFERENCES exploration_nodes(id),session_ref text NOT NULL DEFAULT '',
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','stale')),revision integer NOT NULL DEFAULT 1,
 followup_intent_id bigint REFERENCES exploration_nodes(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(task_id,kind,context_key));
CREATE TABLE intent_dependencies(
 id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 intent_id bigint NOT NULL REFERENCES exploration_nodes(id) ON DELETE CASCADE,
 prerequisite_intent_id bigint REFERENCES exploration_nodes(id) ON DELETE CASCADE,
 capability_id bigint REFERENCES task_capabilities(id) ON DELETE CASCADE,capability_revision integer,
 CHECK((prerequisite_intent_id IS NULL)<>(capability_id IS NULL)));
CREATE UNIQUE INDEX intent_dependency_intent ON intent_dependencies(intent_id,prerequisite_intent_id) WHERE prerequisite_intent_id IS NOT NULL;
CREATE UNIQUE INDEX intent_dependency_capability ON intent_dependencies(intent_id,capability_id) WHERE capability_id IS NOT NULL;
CREATE INDEX intent_dependency_owner ON intent_dependencies(intent_id);
CREATE TABLE fact_revisions(
 id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 fact_id bigint NOT NULL REFERENCES exploration_nodes(id),evidence_id bigint NOT NULL REFERENCES exploration_nodes(id),
 old_payload jsonb NOT NULL,reason text NOT NULL,review_intent_id bigint NOT NULL REFERENCES exploration_nodes(id),
 affected_ids jsonb NOT NULL DEFAULT '[]',created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE task_assertions(
 id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 context_key text NOT NULL,subject text NOT NULL,predicate text NOT NULL,value jsonb NOT NULL,
 fact_id bigint NOT NULL REFERENCES exploration_nodes(id),intent_id bigint NOT NULL REFERENCES exploration_nodes(id),
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(task_id,context_key,subject,predicate,fact_id));
CREATE INDEX task_assertion_key ON task_assertions(task_id,context_key,subject,predicate);
CREATE TABLE task_conflicts(
 id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 fact_a bigint NOT NULL REFERENCES exploration_nodes(id),fact_b bigint NOT NULL REFERENCES exploration_nodes(id),
 review_intent_id bigint REFERENCES exploration_nodes(id),state text NOT NULL DEFAULT 'pending',
 resolution_evidence_id bigint REFERENCES exploration_nodes(id),resolution_note text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(task_id,fact_a,fact_b));
ALTER TABLE findings ADD COLUMN verification_status text NOT NULL DEFAULT 'not_reviewed';
CREATE TABLE finding_verifications(
 id bigserial PRIMARY KEY,finding_id bigint NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
 task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,evidence_version integer NOT NULL,
 source_intent_id bigint REFERENCES exploration_nodes(id),review_intent_id bigint REFERENCES exploration_nodes(id),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','running','verified','not_reproduced','needs_evidence','superseded')),
 summary text NOT NULL DEFAULT '',proof_ids jsonb NOT NULL DEFAULT '[]',evidence_roles jsonb NOT NULL DEFAULT '{}',
 created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,UNIQUE(finding_id,evidence_version));
CREATE INDEX finding_verification_pending ON finding_verifications(task_id,state);
-- Only new findings from active pentest tasks enter the independent validation frontier.
CREATE FUNCTION enqueue_finding_verification() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t tasks%ROWTYPE; src bigint; review bigint; v bigint;
BEGIN
 IF current_setting('gatyusha.finding_report_restore',true)='on' THEN RETURN NEW; END IF;
 SELECT * INTO t FROM tasks WHERE id=NEW.task_id;
 IF NOT FOUND OR NEW.task_id IS NULL OR NEW.node_id IS NULL OR t.exploration_id IS NULL OR t.status<>'running' OR t.paused OR t.queued OR t.deleted_at IS NOT NULL OR t.kind<>'pentest' THEN RETURN NEW; END IF;
 SELECT e.src_id INTO src FROM exploration_edges e JOIN exploration_nodes n ON n.id=e.src_id
  WHERE e.dst_id=NEW.node_id AND e.rel='yields' AND n.kind='intent' ORDER BY e.src_id DESC LIMIT 1;
 UPDATE exploration_nodes SET state='blocked',blocked_reason='finding_evidence_changed',assessment_state='requires_review' WHERE id IN(SELECT review_intent_id FROM finding_verifications WHERE finding_id=NEW.id AND evidence_version<>NEW.evidence_version AND state IN('pending','running')) AND state IN('open','running');
 UPDATE finding_verifications SET state='superseded',finished_at=now() WHERE finding_id=NEW.id AND state IN('pending','running') AND evidence_version<>NEW.evidence_version;
 INSERT INTO finding_verifications(finding_id,task_id,evidence_version,source_intent_id)
 VALUES(NEW.id,NEW.task_id,NEW.evidence_version,src) ON CONFLICT DO NOTHING RETURNING id INTO v;
 IF v IS NULL THEN RETURN NEW; END IF;
 INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload)
 VALUES(t.id,t.exploration_id,'intent','open','verification',7,
 '独立复核发现 #'||NEW.id||'：'||COALESCE(NEW.name,NEW.vulnclass),
 jsonb_build_object('summary','读取verification_context，使用独立会话核对发现 #'||NEW.id||' 的前置、基线、证明与负对照。复用同任务会话材料；先读后测，遵守原任务范围和风险门。使用record_fact保存新证据，再submit_finding_verification。无法安全复现则needs_evidence，不宣称漏洞已修复或不成立。不重复report_finding。',
 'verification_id',v,'finding_id',NEW.id,'source_intent_id',src,'scheduling_class','verification',
 'test_key','finding-verification-'||NEW.id||'-'||NEW.evidence_version)) RETURNING id INTO review;
 UPDATE finding_verifications SET review_intent_id=review WHERE id=v;
 INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) VALUES(t.exploration_id,NEW.node_id,'derived_from',review) ON CONFLICT DO NOTHING;
 UPDATE findings SET verification_status='pending' WHERE id=NEW.id;
 RETURN NEW;
END $$;
CREATE TRIGGER finding_verification_enqueue AFTER INSERT OR UPDATE OF evidence_version ON findings
 FOR EACH ROW EXECUTE FUNCTION enqueue_finding_verification();

CREATE TABLE task_calibration_reviews(
 id bigserial PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 revision text NOT NULL,review_intent_id bigint NOT NULL REFERENCES exploration_nodes(id),
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(task_id,revision));

-- Pausing preserves work; terminal tasks or ended review intents cannot remain pending forever.
CREATE FUNCTION settle_finding_verifications() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tid bigint;
BEGIN
 IF current_setting('gatyusha.finding_report_restore',true)='on' THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='tasks' THEN
  IF NEW.status NOT IN('done','failed','timeout') OR NEW.status=OLD.status THEN RETURN NEW; END IF;
  tid=NEW.id;
  UPDATE finding_verifications SET state='needs_evidence',summary='任务已结束，独立复核尚未完成；保留原始发现与证据',finished_at=now()
   WHERE task_id=tid AND state IN('pending','running');
 ELSE
  IF NEW.kind<>'intent' OR NEW.state NOT IN('done','blocked','exhausted','stopped') OR NEW.state=OLD.state THEN RETURN NEW; END IF;
  tid=NEW.task_id;
  UPDATE finding_verifications SET state=CASE WHEN NEW.blocked_reason='finding_evidence_changed' THEN 'superseded' ELSE 'needs_evidence' END,
   summary='复核意图结束或前置已失效，未形成完整独立结论；保留原始发现与证据',finished_at=now()
   WHERE review_intent_id=NEW.id AND state IN('pending','running');
 END IF;
 UPDATE findings f SET verification_status=v.state FROM finding_verifications v
  WHERE v.task_id=tid AND f.id=v.finding_id AND f.evidence_version=v.evidence_version;
 RETURN NEW;
END $$;
CREATE TRIGGER settle_task_verifications AFTER UPDATE OF status ON tasks FOR EACH ROW EXECUTE FUNCTION settle_finding_verifications();
CREATE TRIGGER settle_intent_verifications AFTER UPDATE OF state ON exploration_nodes FOR EACH ROW EXECUTE FUNCTION settle_finding_verifications();
