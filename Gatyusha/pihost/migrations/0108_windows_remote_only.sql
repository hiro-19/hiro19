-- Retire host-managed Windows VMs. Keep task evidence and cleanup ledgers intact.
SELECT scope_key FROM windows_runtime_settings WHERE scope_key='deployment' FOR UPDATE;

UPDATE windows_enrollments SET expires_at=LEAST(expires_at,now())
WHERE kind='platform' OR bound_device_id IS NOT NULL;

UPDATE windows_nodes SET status='revoked'
WHERE kind='platform' OR id IN (
 SELECT node_id FROM windows_devices WHERE instance_key='local-qemu-eval'
);

UPDATE windows_operations o
SET state=CASE WHEN o.state='queued' THEN 'cancelled' ELSE 'unknown_outcome' END,
 error_code='LOCAL_VM_REMOVED',finished_at=now()
FROM windows_environments e JOIN windows_devices d ON d.id=e.device_id
WHERE o.environment_id=e.id AND d.instance_key='local-qemu-eval'
 AND o.state IN('queued','dispatched','running');

UPDATE tasks SET paused=true,queued=false,stopped_reason='本地Windows虚拟机功能已移除，请连接远程Windows桌面'
WHERE deleted_at IS NULL AND status IN('created','running','paused')
 AND id IN (SELECT t.task_id FROM windows_task_targets t JOIN windows_devices d ON d.id=t.device_id
 WHERE d.instance_key='local-qemu-eval');

UPDATE windows_environments e SET pause_retained=true,resume_operation_id=NULL,
 control_owner='none',control_revision=control_revision+1,
 state=CASE WHEN e.state IN('starting','running','paused') THEN 'recovering' ELSE e.state END,
 last_error='LOCAL_VM_REMOVED'
FROM windows_devices d WHERE e.device_id=d.id AND d.instance_key='local-qemu-eval'
 AND e.state NOT IN('ended','failed');

UPDATE windows_runtime_settings SET selected_device_id=NULL,revision=revision+1
WHERE selected_device_id IN (SELECT id FROM windows_devices WHERE instance_key='local-qemu-eval');

UPDATE windows_devices SET state='removed',deleted_at=COALESCE(deleted_at,now()),updated_at=now()
WHERE instance_key='local-qemu-eval';

UPDATE windows_vm_jobs SET state='cancelled',finished_at=now()
WHERE state IN('queued','dispatched','running');
UPDATE windows_profiles SET enabled=false;
