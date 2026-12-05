ALTER TABLE windows_environments ADD COLUMN desktop_released boolean NOT NULL DEFAULT false;
ALTER TABLE windows_environments ADD COLUMN suspend_operation_id uuid;
DROP INDEX windows_environment_device_owner;
CREATE UNIQUE INDEX windows_environment_device_owner ON windows_environments(device_id)
 WHERE state NOT IN('ended','failed') AND NOT desktop_released;
