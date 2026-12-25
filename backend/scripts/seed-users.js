// Creates (or resets) the four test users from the brief.
// Passwords come from env vars (backend/.env locally) and are never in code:
//   SEED_PASSWORD_CREATOR1, SEED_PASSWORD_CREATOR2, SEED_PASSWORD_APPROVER1, SEED_PASSWORD_LEAD1
// Re-running is safe: existing users get their roles and password reset.
import '../src/lib/env.js';
import bcrypt from 'bcryptjs';
import { getPool } from '../src/lib/db.js';

const USERS = [
  { username: 'creator1',  fullName: 'Creator One',  isCreator: true,  isApprover: false },
  { username: 'creator2',  fullName: 'Creator Two',  isCreator: true,  isApprover: false },
  { username: 'approver1', fullName: 'Approver One', isCreator: false, isApprover: true },
  { username: 'lead1',     fullName: 'Lead One',     isCreator: true,  isApprover: true },
];

const rounds = Number(process.env.BCRYPT_ROUNDS) || 12;
const pool = getPool();
if (!pool) { console.error('DATABASE_URL is not set'); process.exit(1); }

const missing = USERS.map((u) => `SEED_PASSWORD_${u.username.toUpperCase()}`).filter((k) => !process.env[k]);
if (missing.length) { console.error(`Missing env vars: ${missing.join(', ')}`); process.exit(1); }

const result = [];
for (const u of USERS) {
  const hash = await bcrypt.hash(process.env[`SEED_PASSWORD_${u.username.toUpperCase()}`], rounds);
  const { rows } = await pool.query(
    `INSERT INTO users (username, full_name, password_hash, is_creator, is_approver)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (username) DO UPDATE
       SET full_name = EXCLUDED.full_name, password_hash = EXCLUDED.password_hash,
           is_creator = EXCLUDED.is_creator, is_approver = EXCLUDED.is_approver, is_active = true
     RETURNING id, username, is_creator, is_approver`,
    [u.username, u.fullName, hash, u.isCreator, u.isApprover],
  );
  result.push(rows[0]);
}
console.table(result);
await pool.end();
