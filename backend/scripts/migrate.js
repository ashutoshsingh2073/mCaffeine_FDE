// CLI: apply pending migrations to DATABASE_URL (runs on every `npm start`).
import '../src/lib/env.js';
import { getPool } from '../src/lib/db.js';
import { migrate } from '../src/lib/migrations.js';
import { logger } from '../src/lib/logger.js';

migrate(getPool())
  .then(() => { logger.info('Migrations up to date'); return getPool().end(); })
  .catch((err) => { logger.error('Migration failed', { error: err.message }); process.exit(1); });
