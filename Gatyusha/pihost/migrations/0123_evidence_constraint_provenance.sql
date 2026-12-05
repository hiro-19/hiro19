-- Coverage is backed by a completed execution receipt, never by an asset mention.
CREATE TABLE asset_test_evidence (
  id BIGSERIAL PRIMARY KEY,
  task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  asset_id BIGINT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  fact_id BIGINT NOT NULL REFERENCES exploration_nodes(id) ON DELETE CASCADE,
  tool_call_id BIGINT REFERENCES tool_calls(id) ON DELETE SET NULL,
  receipt_id BIGINT NOT NULL,
  receipt JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(task_id,asset_id,fact_id,receipt_id)
);
CREATE INDEX asset_test_evidence_task_idx ON asset_test_evidence(task_id,asset_id);

-- Existing restrictions retain their effect. Unknown historical provenance is
-- explicitly legacy; it must not be relabelled as a verified user instruction.
ALTER TABLE task_constraints ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'legacy'
  CHECK(source_kind IN ('user','system','legacy'));
ALTER TABLE task_constraints ADD COLUMN source_reference TEXT;
ALTER TABLE task_constraints ADD COLUMN source_quote TEXT;
UPDATE task_constraints SET source_kind='user',source_reference='manual'
  WHERE origin='human';
