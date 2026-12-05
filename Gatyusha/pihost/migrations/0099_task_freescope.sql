-- Task-local policy overlay. Existing policy rows remain untouched.
ALTER TABLE tasks ADD COLUMN freescope BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tasks ADD COLUMN freescope_options JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE tasks ADD COLUMN policy_revision INTEGER NOT NULL DEFAULT 0 CHECK (policy_revision >= 0);
ALTER TABLE tasks ADD CONSTRAINT tasks_freescope_options_object CHECK (jsonb_typeof(freescope_options) = 'object');
ALTER TABLE tool_calls ADD COLUMN policy_mode TEXT NOT NULL DEFAULT 'standard' CHECK (policy_mode IN ('standard','freescope'));
ALTER TABLE tool_calls ADD COLUMN policy_revision INTEGER NOT NULL DEFAULT 0;
