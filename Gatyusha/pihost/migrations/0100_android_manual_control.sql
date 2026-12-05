ALTER TABLE android_login_assistance ADD COLUMN IF NOT EXISTS reason text NOT NULL DEFAULT 'login'
 CHECK (reason IN ('login','manual'));
