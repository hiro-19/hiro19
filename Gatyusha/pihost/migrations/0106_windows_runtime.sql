CREATE TABLE windows_enrollments (
 id uuid PRIMARY KEY,code_hash text NOT NULL UNIQUE,kind text NOT NULL CHECK(kind IN('desktop','platform')),
 bound_device_id uuid,expires_at timestamptz NOT NULL,claimed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE windows_nodes (
 id uuid PRIMARY KEY,name text NOT NULL,kind text NOT NULL CHECK(kind IN('desktop','platform')),token_hash text NOT NULL,
 status text NOT NULL DEFAULT 'offline' CHECK(status IN('online','offline','revoked')),epoch bigint NOT NULL DEFAULT 0,
 instance_id uuid,identity text NOT NULL DEFAULT '',descriptor jsonb NOT NULL DEFAULT '{}',last_seen_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE windows_devices (
 id uuid PRIMARY KEY,node_id uuid REFERENCES windows_nodes(id),kind text NOT NULL CHECK(kind IN('physical','virtual')),
 name text NOT NULL,identity text NOT NULL,runtime_generation bigint NOT NULL DEFAULT 1,boot_id text NOT NULL DEFAULT '',
 state text NOT NULL DEFAULT 'offline',desktop jsonb NOT NULL DEFAULT '{}',capabilities jsonb NOT NULL DEFAULT '{}',
 host_node_id uuid REFERENCES windows_nodes(id),instance_key text,profile_id uuid,owned boolean NOT NULL DEFAULT false,
 deleted_at timestamptz,updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(node_id,identity)
);
CREATE TABLE windows_runtime_settings(scope_key text PRIMARY KEY,revision bigint NOT NULL DEFAULT 1,selected_device_id uuid REFERENCES windows_devices(id));
INSERT INTO windows_runtime_settings(scope_key) VALUES('deployment');
CREATE TABLE windows_profiles (
 id uuid PRIMARY KEY,node_id uuid NOT NULL REFERENCES windows_nodes(id),local_key text NOT NULL,name text NOT NULL,
 provider text NOT NULL CHECK(provider IN('hyperv','qemu')),image_sha256 text NOT NULL,descriptor jsonb NOT NULL DEFAULT '{}',
 state text NOT NULL DEFAULT 'unverified',enabled boolean NOT NULL DEFAULT true,UNIQUE(node_id,local_key)
);
CREATE TABLE windows_vm_jobs (
 id uuid PRIMARY KEY,node_id uuid NOT NULL REFERENCES windows_nodes(id),device_id uuid NOT NULL REFERENCES windows_devices(id),
 kind text NOT NULL CHECK(kind IN('create','start','stop','destroy','reset')),state text NOT NULL DEFAULT 'queued',
 payload jsonb NOT NULL,params_hash text NOT NULL,result jsonb,deadline_at timestamptz NOT NULL,
 delivered_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz
);
CREATE TABLE windows_packages (
 id uuid PRIMARY KEY,task_id bigint REFERENCES tasks(id) ON DELETE RESTRICT,name text NOT NULL,sha256 text NOT NULL,
 size bigint NOT NULL,metadata jsonb NOT NULL DEFAULT '{}',created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE windows_task_targets (
 task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,device_id uuid NOT NULL REFERENCES windows_devices(id),
 package_id uuid NOT NULL REFERENCES windows_packages(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE windows_environments (
 id uuid PRIMARY KEY,task_id bigint NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,device_id uuid NOT NULL REFERENCES windows_devices(id),
 package_id uuid REFERENCES windows_packages(id),state text NOT NULL DEFAULT 'starting',runtime_generation bigint NOT NULL,
 desktop_id text NOT NULL,fence bigint NOT NULL DEFAULT 1,control_owner text NOT NULL DEFAULT 'worker',
 control_revision bigint NOT NULL DEFAULT 1,confirmed_revision bigint NOT NULL DEFAULT 0,
 pause_retained boolean NOT NULL DEFAULT false,resume_operation_id uuid,resources jsonb NOT NULL DEFAULT '[]',
 installation_candidates jsonb NOT NULL DEFAULT '[]',cleanup_result jsonb,last_error text,created_at timestamptz NOT NULL DEFAULT now(),ended_at timestamptz
);
CREATE UNIQUE INDEX windows_environment_device_owner ON windows_environments(device_id) WHERE state NOT IN('ended','failed');
CREATE UNIQUE INDEX windows_environment_task_owner ON windows_environments(task_id) WHERE state NOT IN('ended','failed');
CREATE TABLE windows_desktop_leases (
 environment_id uuid PRIMARY KEY REFERENCES windows_environments(id) ON DELETE RESTRICT,intent_id bigint,
 actor_key text,worker_generation text,revision bigint NOT NULL DEFAULT 1,expires_at timestamptz
);
CREATE TABLE windows_operations (
 id uuid PRIMARY KEY,environment_id uuid NOT NULL REFERENCES windows_environments(id) ON DELETE RESTRICT,
 task_id bigint NOT NULL,intent_id bigint,actor_type text NOT NULL CHECK(actor_type IN('worker','human','admin')),
 actor_key text NOT NULL,idempotency_key text NOT NULL,kind text NOT NULL,payload jsonb NOT NULL,params_hash text NOT NULL,
 state text NOT NULL DEFAULT 'queued',result jsonb,error_code text,node_epoch bigint NOT NULL,
 runtime_generation bigint NOT NULL,fence bigint NOT NULL,control_revision bigint NOT NULL,lease_revision bigint NOT NULL,
 deadline_at timestamptz NOT NULL,delivered_at timestamptz,started_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
 UNIQUE(environment_id,actor_key,idempotency_key)
);
CREATE INDEX windows_pending_operations ON windows_operations(state,created_at);
CREATE TABLE windows_handoffs (
 task_id bigint PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,environment_id uuid NOT NULL REFERENCES windows_environments(id),
 revision uuid NOT NULL,request_key uuid NOT NULL,state text NOT NULL,reason text NOT NULL DEFAULT 'manual',
 execution_drained boolean NOT NULL DEFAULT false,operation_id uuid,paused_children jsonb NOT NULL DEFAULT '[]',
 remaining_ms bigint,started_at timestamptz NOT NULL DEFAULT now(),confirmed_at timestamptz,last_error text
);
CREATE TABLE windows_artifacts (
 id uuid PRIMARY KEY,task_id bigint NOT NULL,environment_id uuid REFERENCES windows_environments(id) ON DELETE RESTRICT,
 operation_id uuid REFERENCES windows_operations(id) ON DELETE RESTRICT,kind text NOT NULL,mime text NOT NULL,
 sha256 text NOT NULL,size bigint NOT NULL,metadata jsonb NOT NULL DEFAULT '{}',created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE windows_snapshots (
 id uuid PRIMARY KEY,task_id bigint NOT NULL,environment_id uuid NOT NULL REFERENCES windows_environments(id),
 runtime_generation bigint NOT NULL,control_revision bigint NOT NULL,desktop_id text NOT NULL,snapshot jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE windows_cleanup_jobs (
 environment_id uuid PRIMARY KEY REFERENCES windows_environments(id) ON DELETE RESTRICT,task_id bigint NOT NULL,
 state text NOT NULL DEFAULT 'pending',reason text NOT NULL,last_error text,attempts integer NOT NULL DEFAULT 0,
 next_attempt_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE windows_file_cleanup(id uuid PRIMARY KEY,task_id bigint NOT NULL,kind text NOT NULL,last_error text);
CREATE TABLE windows_events(seq bigserial PRIMARY KEY,task_id bigint,environment_id uuid,device_id uuid,kind text NOT NULL,payload jsonb NOT NULL DEFAULT '{}',created_at timestamptz NOT NULL DEFAULT now());
