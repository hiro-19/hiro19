-- The serial connector's control receipt proves previous operations have stopped,
-- without claiming their uncertain side effects succeeded or failed.
ALTER TABLE windows_operations ADD COLUMN quiesced_at timestamptz;
