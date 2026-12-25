import pg from 'pg';
import { logger } from './logger.js';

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
