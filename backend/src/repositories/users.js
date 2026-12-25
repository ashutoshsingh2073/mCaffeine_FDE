// All SQL for the users table. Passed into the app so tests can swap in a fake.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createUserRepo(getPool) {
  const db = () => {
    const pool = getPool();
    if (!pool) throw new Error('DATABASE_URL is not set');
    return pool;
  };

  return {
    async findByUsername(username) {
      const { rows } = await db().query(
        `SELECT id, username, full_name, password_hash, is_creator, is_approver, is_active
         FROM users WHERE username = $1`,
        [username],
      );
      return rows[0] ?? null;
    },

    // The user behind a session, plus whether that exact token was logged out.
    // One round trip, run on every authenticated request.
    async findSessionUser(id, tokenHash) {
      if (!UUID_RE.test(id)) return null;
      const { rows } = await db().query(
        `SELECT id, username, full_name, is_creator, is_approver, is_active,
                EXISTS (SELECT 1 FROM revoked_sessions WHERE token_hash = $2) AS revoked
         FROM users WHERE id = $1`,
        [id, tokenHash],
      );
      return rows[0] ?? null;
    },

    // Logout: refuse this token from now on, and drop fingerprints of tokens
    // that have expired anyway.
    async revokeSession({ tokenHash, userId, expiresAt }) {
      if (!UUID_RE.test(userId)) return;
      await db().query(
        `INSERT INTO revoked_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)
         ON CONFLICT (token_hash) DO NOTHING`,
        [tokenHash, userId, expiresAt],
      );
      await db().query('DELETE FROM revoked_sessions WHERE expires_at < now()');
    },
  };
}
