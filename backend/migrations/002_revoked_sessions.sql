-- 002: let logout actually end a session.
-- A JWT can't be deleted server-side, so on logout we store a SHA-256
-- fingerprint of that exact token and refuse it from then on. Rows are only
-- needed until the token would have expired anyway, then they are cleaned up.
CREATE TABLE revoked_sessions (
  token_hash  text        PRIMARY KEY,              -- sha256(token), never the token itself
  user_id     uuid        NOT NULL REFERENCES users(id),
  expires_at  timestamptz NOT NULL,                 -- the token's own exp
  revoked_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX revoked_sessions_expires_at_idx ON revoked_sessions (expires_at);

-- Not reachable through Supabase's public REST API (same as users).
ALTER TABLE revoked_sessions ENABLE ROW LEVEL SECURITY;
