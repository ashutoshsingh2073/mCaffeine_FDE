-- 001: users and their roles.
-- Roles are two independent flags (not a single "role" column) because one
-- person can hold both, e.g. lead1 is a Creator AND an Approver.

CREATE TABLE users (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Stored lowercase; login lowercases what the user types.
  username      text        NOT NULL UNIQUE
                            CONSTRAINT users_username_format CHECK (username ~ '^[a-z0-9._-]{3,50}$'),
  full_name     text,
  password_hash text        NOT NULL,           -- bcrypt hash, salt is embedded in it
  is_creator    boolean     NOT NULL DEFAULT false,
  is_approver   boolean     NOT NULL DEFAULT false,
  -- Users are deactivated, never deleted, so the action history can always
  -- point at who did what.
  is_active     boolean     NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT users_has_a_role CHECK (is_creator OR is_approver)
);

-- Supabase exposes the public schema through its REST API (anon key).
-- Enabling RLS with no policies blocks that path entirely; our backend
-- connects as the table owner, which bypasses RLS.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
