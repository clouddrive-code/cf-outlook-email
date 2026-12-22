-- Per-account health: surface WHY an account cannot read mail (expired/revoked
-- refresh token, IMAP-only scope, Graph throttling...) instead of a bare
-- status='error', and when it last synced successfully.
ALTER TABLE accounts ADD COLUMN last_error TEXT DEFAULT '';
ALTER TABLE accounts ADD COLUMN last_error_at TEXT;
ALTER TABLE accounts ADD COLUMN last_sync_at TEXT;
