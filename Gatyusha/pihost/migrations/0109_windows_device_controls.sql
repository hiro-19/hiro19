CREATE TABLE windows_device_controls (
 id uuid PRIMARY KEY,
 device_id uuid NOT NULL UNIQUE REFERENCES windows_devices(id),
 request_key uuid NOT NULL,
 node_epoch bigint NOT NULL,
 runtime_generation bigint NOT NULL,
 desktop_id text NOT NULL,
 expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);

-- Show a claimed connector immediately, including before its first desktop heartbeat.
INSERT INTO windows_devices(id,node_id,kind,name,identity)
SELECT gen_random_uuid(),n.id,'physical',n.name,'' FROM windows_nodes n
WHERE n.kind='desktop' AND n.status<>'revoked'
AND NOT EXISTS(SELECT 1 FROM windows_devices d WHERE d.node_id=n.id);
