-- Preserve execution generation through a queued request; bigint host_generation is legacy.
ALTER TABLE android_device_requests ADD COLUMN IF NOT EXISTS worker_generation text NOT NULL DEFAULT '';
