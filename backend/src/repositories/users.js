// All SQL for the users table. Passed into the app so tests can swap in a fake.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createUserRepo(getPool) {
  const db = () => {
    const pool = getPool();
    if (!pool) throw new Error('DATABASE_URL is not set');
    return pool;
  };

  return {
    async findById(id) {
      if (!UUID_RE.test(id)) return null;
      const { rows } = await db().query(
        'SELECT id, username, full_name, is_creator, is_approver, is_active FROM users WHERE id = $1',
        [id],
      );
      return rows[0] ?? null;
    },

    async findByUsername(username) {
      const { rows } = await db().query(
        `SELECT id, username, full_name, password_hash, is_creator, is_approver, is_active
         FROM users WHERE username = $1`,
        [username],
      );
      return rows[0] ?? null;
    },
  };
}
