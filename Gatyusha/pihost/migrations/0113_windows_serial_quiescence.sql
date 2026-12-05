-- An uncertain outcome and an execution still in progress are different states.
-- A later authenticated receipt on the same serial connector proves an earlier
-- timed-out command returned; its side effects remain unknown.
ALTER TABLE windows_operations ADD COLUMN quiescence_proof_operation_id uuid REFERENCES windows_operations(id);
CREATE INDEX windows_unconfirmed_execution ON windows_operations(environment_id,node_epoch,fence,control_revision,runtime_generation,actor_key,finished_at)
 WHERE state='unknown_outcome' AND quiesced_at IS NULL;

CREATE FUNCTION windows_reconcile_serial_receipt(proof_id uuid) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE changed integer;
BEGIN
 UPDATE windows_operations uncertain
 SET quiesced_at=now(),quiescence_proof_operation_id=proof.id
 FROM windows_operations proof
 WHERE proof.id=proof_id
  AND proof.actor_type='worker' AND proof.state='succeeded'
  AND proof.started_at IS NOT NULL AND proof.finished_at>=proof.started_at
  AND proof.result->>'ok'='true'
  AND proof.result->>'operation_id'=proof.id::text
  AND proof.result->>'environment_id'=proof.environment_id::text
  AND proof.result->>'device_id'=proof.payload->>'device_id'
  AND proof.result->>'fence'=proof.fence::text
  AND proof.result->>'control_revision'=proof.control_revision::text
  AND proof.result->>'runtime_generation'=proof.runtime_generation::text
  AND uncertain.id<>proof.id AND uncertain.environment_id=proof.environment_id
  AND uncertain.actor_type='worker' AND uncertain.actor_key=proof.actor_key
  AND uncertain.node_epoch=proof.node_epoch AND uncertain.fence=proof.fence
  AND uncertain.lease_revision=proof.lease_revision
  AND uncertain.control_revision=proof.control_revision
  AND uncertain.runtime_generation=proof.runtime_generation
  AND uncertain.state='unknown_outcome' AND uncertain.error_code='UNKNOWN_OUTCOME'
  AND uncertain.result->>'reason'='UNKNOWN_OUTCOME'
  AND uncertain.quiesced_at IS NULL AND uncertain.finished_at IS NOT NULL
  AND uncertain.created_at<proof.created_at AND uncertain.finished_at<=proof.started_at;
 GET DIAGNOSTICS changed=ROW_COUNT;
 RETURN changed;
END;
$$;

CREATE FUNCTION windows_confirm_serial_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.actor_type='worker' AND NEW.state='succeeded' THEN
  PERFORM windows_reconcile_serial_receipt(NEW.id);
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER windows_confirm_serial_receipt
 AFTER UPDATE OF state,result,finished_at ON windows_operations
 FOR EACH ROW EXECUTE FUNCTION windows_confirm_serial_receipt();

-- Repair already persisted pairs as well. A bare timeout, elapsed clock or
-- reconnect is deliberately insufficient evidence to release an execution.
SELECT windows_reconcile_serial_receipt(proof.id)
 FROM windows_operations proof
 WHERE proof.actor_type='worker' AND proof.state='succeeded'
  AND EXISTS(SELECT 1 FROM windows_operations uncertain
   WHERE uncertain.environment_id=proof.environment_id
    AND uncertain.state='unknown_outcome' AND uncertain.quiesced_at IS NULL);
