import pg from 'pg';
import { logger } from './logger.js';

// How Postgres values come back to JavaScript:
// - DATE (oid 1082): keep the 'YYYY-MM-DD' string. The default turns it into a
//   JS Date at local midnight, which can shift the day across timezones.
// - BIGINT (oid 20): a JS number. Our bigints are paise and row counts, far
//   below Number.MAX_SAFE_INTEGER (9e15 paise = ₹90 lakh crore).
// - NUMERIC stays a string (exact), e.g. quantity '2.500'.
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error(`BIGINT ${v} is too large for a JS number`);
  return n;
});

// Connection pool to Supabase Postgres. Created lazily so the app can still
// boot (and /health can report the problem) when DATABASE_URL is missing.
let pool = null;

export function getPool() {
  if (!process.env.DATABASE_URL) return null;
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false }, // Supabase requires TLS
      max: 5,
      connectionTimeoutMillis: 5000,
    });
    pool.on('error', (err) => logger.error('Postgres pool error', { error: err.message }));
  }
  return pool;
}

// Throws if the database is not configured or not reachable.
export async function pingDatabase() {
  const p = getPool();
  if (!p) throw new Error('DATABASE_URL is not set');
  await p.query('SELECT 1');
}
