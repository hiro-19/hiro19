CREATE TABLE windows_test_items(
 task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,intent_id bigint NOT NULL,key text NOT NULL,
 title text NOT NULL,required boolean NOT NULL DEFAULT true,evidence_kinds jsonb NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN('pending','executed','failed','blocked','skipped')),
 detail text NOT NULL DEFAULT '',evidence_refs jsonb NOT NULL DEFAULT '[]',updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(task_id,intent_id,key)
);

ALTER TABLE windows_environments ADD COLUMN installation_review_required boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX windows_active_desktop_identity ON windows_nodes(identity) WHERE kind='desktop' AND identity<>'' AND status<>'revoked';
