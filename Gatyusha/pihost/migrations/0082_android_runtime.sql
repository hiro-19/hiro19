-- Android dynamic testing: P1 identity/config foundation (nodes, devices, profiles, selection, leases/sessions skeleton).
CREATE TABLE IF NOT EXISTS android_nodes (
  id                 uuid PRIMARY KEY,
  kind               text NOT NULL CHECK (kind IN ('platform','connector')),
  identity_key       text NOT NULL,
  protocol_version   int  NOT NULL DEFAULT 1,
  status             text NOT NULL DEFAULT 'offline' CHECK (status IN ('online','offline','revoked')),
  last_seen_at       timestamptz,
  capabilities       jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision           bigint NOT NULL DEFAULT 1,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, identity_key)
);

CREATE TABLE IF NOT EXISTS android_image_profiles (
  id                 uuid PRIMARY KEY,
  name               text NOT NULL UNIQUE,
  api_level          int  NOT NULL,
  abi                text NOT NULL,
  image_digest       text,
  runtime_manifest   jsonb NOT NULL DEFAULT '{}'::jsonb,
  validation_state   text NOT NULL DEFAULT 'unvalidated'
                     CHECK (validation_state IN ('unvalidated','validating','validated','failed')),
  enabled            boolean NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS android_devices (
  id                 uuid PRIMARY KEY,
  node_id            uuid REFERENCES android_nodes(id) ON DELETE SET NULL,
  kind               text NOT NULL CHECK (kind IN ('virtual','phone')),
  name               text NOT NULL,
  stable_identity    text NOT NULL,
  transport          jsonb NOT NULL DEFAULT '{}'::jsonb,
  profile_id         uuid REFERENCES android_image_profiles(id) ON DELETE SET NULL,
  runtime_generation int  NOT NULL DEFAULT 0 CHECK (runtime_generation >= 0),
  lifecycle          text NOT NULL DEFAULT 'creating'
                     CHECK (lifecycle IN ('creating','ready','deleting','removed','failed')),
  connection_state   text NOT NULL DEFAULT 'unknown'
                     CHECK (connection_state IN ('unknown','connecting','authorizing','online','offline','identity_conflict')),
  capabilities       jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision           bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  deleted_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (node_id, stable_identity)
);
CREATE INDEX IF NOT EXISTS android_devices_live ON android_devices(kind, lifecycle) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS android_selection (
  scope_key          text PRIMARY KEY,
  selected_device_id uuid REFERENCES android_devices(id) ON DELETE RESTRICT,
  revision           bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         text NOT NULL DEFAULT 'system'
);
INSERT INTO android_selection(scope_key, selected_device_id, revision, updated_by)
VALUES ('deployment', NULL, 1, 'system')
ON CONFLICT (scope_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS android_device_leases (
  device_id      uuid PRIMARY KEY REFERENCES android_devices(id) ON DELETE RESTRICT,
  session_id     uuid UNIQUE,
  fence_epoch    bigint NOT NULL DEFAULT 0 CHECK (fence_epoch >= 0),
  node_ack_epoch bigint NOT NULL DEFAULT 0,
  expires_at     timestamptz,
  state          text NOT NULL DEFAULT 'free'
                 CHECK (state IN ('free','reserved','active','revoking','cleaning','quarantined')),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS android_device_requests (
  id                 uuid PRIMARY KEY,
  device_id          uuid NOT NULL REFERENCES android_devices(id) ON DELETE RESTRICT,
  selection_revision bigint NOT NULL,
  task_id            bigint,
  intent_id          bigint,
  actor_key          text NOT NULL,
  host_generation    bigint NOT NULL DEFAULT 0,
  queue_seq          bigint GENERATED ALWAYS AS IDENTITY,
  state              text NOT NULL DEFAULT 'queued'
                     CHECK (state IN ('waiting_device','queued','starting','granted','cancelled','expired','failed')),
  deadline_at        timestamptz,
  idempotency_key    text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (actor_key, idempotency_key)
);
CREATE INDEX IF NOT EXISTS android_requests_queue ON android_device_requests(device_id, queue_seq);

CREATE TABLE IF NOT EXISTS android_sessions (
  id                 uuid PRIMARY KEY,
  request_id         uuid REFERENCES android_device_requests(id) ON DELETE SET NULL,
  device_id          uuid NOT NULL REFERENCES android_devices(id) ON DELETE RESTRICT,
  selection_revision bigint NOT NULL,
  task_id            bigint,
  intent_id          bigint,
  runtime_generation int NOT NULL DEFAULT 0,
  state              text NOT NULL DEFAULT 'starting'
                     CHECK (state IN ('starting','running','paused','recovering','stopping','cleaning','ended','failed','quarantined')),
  control_owner      text NOT NULL DEFAULT 'worker' CHECK (control_owner IN ('worker','human','none')),
  control_revision   bigint NOT NULL DEFAULT 1,
  network_binding    jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_error         text,
  started_at         timestamptz NOT NULL DEFAULT now(),
  ended_at           timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS android_sessions_one_live
  ON android_sessions(device_id) WHERE state IN ('starting','running','paused','recovering','stopping','cleaning');

CREATE TABLE IF NOT EXISTS android_events (
  seq          bigserial PRIMARY KEY,
  task_id      bigint,
  session_id   uuid,
  device_id    uuid,
  kind         text NOT NULL,
  severity     text NOT NULL DEFAULT 'info',
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS android_events_task ON android_events(task_id, seq);
CREATE INDEX IF NOT EXISTS android_events_session ON android_events(session_id, seq);
