CREATE TABLE identity_accounts (
 task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
 origin text NOT NULL, username text NOT NULL,
 owner_intent bigint REFERENCES exploration_nodes(id) ON DELETE SET NULL,
 lease_until timestamptz, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 blocked boolean NOT NULL DEFAULT false, blocked_reason text NOT NULL DEFAULT '',
 established boolean NOT NULL DEFAULT false,
 PRIMARY KEY(task_id,origin,username)
);
CREATE TABLE identity_attempts (
 id uuid PRIMARY KEY,task_id bigint NOT NULL,origin text NOT NULL,username text NOT NULL,
 intent_id bigint NOT NULL REFERENCES exploration_nodes(id) ON DELETE CASCADE,
 candidate_hash text NOT NULL, outcome text NOT NULL DEFAULT 'reserved',
 evidence_id bigint REFERENCES exploration_nodes(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
 FOREIGN KEY(task_id,origin,username) REFERENCES identity_accounts(task_id,origin,username) ON DELETE CASCADE,
 UNIQUE(task_id,origin,username,candidate_hash)
);
CREATE INDEX identity_attempts_account ON identity_attempts(task_id,origin,username,created_at);
