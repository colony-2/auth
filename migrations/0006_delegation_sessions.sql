CREATE TABLE delegation_sessions (
  session_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES subjects(subject_id) ON DELETE CASCADE,
  audience TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

ALTER TABLE refresh_sessions ADD COLUMN origin_session_id TEXT;
ALTER TABLE service_drafts ADD COLUMN delegation_json TEXT;
