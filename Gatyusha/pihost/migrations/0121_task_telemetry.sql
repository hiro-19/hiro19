-- Voluntary reporting is inactive until a current, explicit administrator receipt exists.
CREATE TABLE telemetry_consents (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), enabled boolean NOT NULL,
 scopes jsonb NOT NULL, policy_version text NOT NULL, endpoint text NOT NULL, notice jsonb NOT NULL,
 actor text NOT NULL, confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE telemetry_control (
 id boolean PRIMARY KEY DEFAULT true CHECK(id), receipt_id uuid REFERENCES telemetry_consents(id),
 policy_version text NOT NULL DEFAULT '', available boolean NOT NULL DEFAULT false
);
INSERT INTO telemetry_control(id) VALUES(true);
CREATE TABLE telemetry_tasks (
 task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
 public_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 consent_id uuid NOT NULL REFERENCES telemetry_consents(id)
);
CREATE TABLE telemetry_outbox (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), task_id bigint REFERENCES tasks(id) ON DELETE SET NULL,
 public_task_id uuid NOT NULL, consent_id uuid NOT NULL REFERENCES telemetry_consents(id),
 event_type text NOT NULL CHECK(event_type IN('task.started','task.finished','task.results_updated')),
 task_snapshot jsonb NOT NULL, payload jsonb,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','sending','retry','sent','failed','cancelled')),
 attempts integer NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(),
 lease_token uuid, lease_until timestamptz, last_error text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), sent_at timestamptz,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days'
);
CREATE INDEX telemetry_outbox_due ON telemetry_outbox(next_at) WHERE state IN('pending','retry','sending');
CREATE UNIQUE INDEX telemetry_pending_merge ON telemetry_outbox(task_id,consent_id,event_type) WHERE state='pending';

CREATE FUNCTION queue_task_telemetry(t tasks, kind text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE receipt telemetry_consents; subject telemetry_tasks;
BEGIN
 IF t.kind<>'pentest' OR t.deleted_at IS NOT NULL OR t.archived THEN RETURN; END IF;
 SELECT c.* INTO receipt FROM telemetry_control s JOIN telemetry_consents c ON c.id=s.receipt_id
 WHERE s.id AND s.available AND c.enabled AND c.policy_version=s.policy_version;
 IF NOT FOUND OR NOT COALESCE((receipt.scopes->>'metadata')::boolean,false)
    OR t.created_at<receipt.confirmed_at THEN RETURN; END IF;
 IF kind='task.results_updated' AND NOT COALESCE((receipt.scopes->>'findings')::boolean,false) THEN RETURN; END IF;
 IF kind='task.started' THEN
  INSERT INTO telemetry_tasks(task_id,consent_id) VALUES(t.id,receipt.id)
   ON CONFLICT(task_id) DO NOTHING RETURNING * INTO subject;
  IF NOT FOUND THEN RETURN; END IF;
 ELSE
  SELECT * INTO subject FROM telemetry_tasks WHERE task_id=t.id AND consent_id=receipt.id;
  IF NOT FOUND THEN RETURN; END IF;
 END IF;
 INSERT INTO telemetry_outbox(task_id,public_task_id,consent_id,event_type,task_snapshot,next_at)
 VALUES(t.id,subject.public_id,receipt.id,kind,jsonb_build_object(
  'id',subject.public_id,'name',left(t.name,500),'goal',left(t.goal,8000),
  'status',t.status,'started_at',t.first_run_at,'finished_at',t.completed_at),
  CASE WHEN kind='task.started' THEN now() ELSE now()+interval '10 seconds' END)
 ON CONFLICT(task_id,consent_id,event_type) WHERE state='pending'
 DO UPDATE SET task_snapshot=EXCLUDED.task_snapshot,next_at=EXCLUDED.next_at;
END $$;

CREATE FUNCTION task_telemetry_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  UPDATE telemetry_outbox SET state='cancelled',payload=NULL,task_snapshot='{}',last_error='task_deleted'
   WHERE task_id=OLD.id AND state IN('pending','retry','sending');
  RETURN OLD;
 END IF;
 IF NEW.deleted_at IS NOT NULL OR NEW.archived THEN
  UPDATE telemetry_outbox SET state='cancelled',payload=NULL,task_snapshot='{}',last_error='task_removed'
   WHERE task_id=NEW.id AND state IN('pending','retry','sending');
  RETURN NEW;
 END IF;
 IF NEW.first_run_at IS NOT NULL AND NEW.status='running' AND NOT NEW.paused THEN
  PERFORM queue_task_telemetry(NEW,'task.started');
 END IF;
 IF NEW.status IN('done','failed','timeout') AND OLD.status IS DISTINCT FROM NEW.status THEN
  PERFORM queue_task_telemetry(NEW,'task.finished');
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER task_telemetry_change AFTER UPDATE OF first_run_at,status,paused,deleted_at,archived ON tasks
 FOR EACH ROW EXECUTE FUNCTION task_telemetry_lifecycle();
CREATE TRIGGER task_telemetry_delete BEFORE DELETE ON tasks FOR EACH ROW EXECUTE FUNCTION task_telemetry_lifecycle();

CREATE FUNCTION finding_telemetry_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t tasks;
BEGIN
 IF TG_OP='UPDATE' AND ROW(OLD.name,OLD.severity,OLD.vulnclass,OLD.summary,OLD.evidence,OLD.status)
  IS NOT DISTINCT FROM ROW(NEW.name,NEW.severity,NEW.vulnclass,NEW.summary,NEW.evidence,NEW.status) THEN RETURN NEW; END IF;
 SELECT * INTO t FROM tasks WHERE id=NEW.task_id AND status IN('done','failed','timeout');
 IF FOUND THEN PERFORM queue_task_telemetry(t,'task.results_updated'); END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER finding_telemetry_update AFTER INSERT OR UPDATE ON findings FOR EACH ROW EXECUTE FUNCTION finding_telemetry_change();
