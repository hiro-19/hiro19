CREATE TABLE windows_device_operations (
 id uuid PRIMARY KEY,
 device_id uuid NOT NULL REFERENCES windows_devices(id),
 node_id uuid NOT NULL REFERENCES windows_nodes(id),
 kind text NOT NULL CHECK(kind IN('uac.enable','uac.restore')),
 request_key uuid NOT NULL,
 params_hash text NOT NULL,
 payload jsonb NOT NULL,
 before_state jsonb NOT NULL,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN('queued','dispatched','running','succeeded','failed','cancelled','unknown_outcome')),
 node_epoch bigint NOT NULL,
 result jsonb,
 error_code text,
 deadline_at timestamptz NOT NULL,
 delivered_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 finished_at timestamptz,
 UNIQUE(device_id,request_key)
);
CREATE UNIQUE INDEX windows_device_configuration_pending ON windows_device_operations(device_id) WHERE state IN('queued','dispatched','running');
