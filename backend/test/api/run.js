// Runs the API tests against a THROWAWAY local PostgreSQL 17 server and a
// local fake Storage server. Never touches the real Supabase database or bucket:
//   - the real .env is never loaded (PO_TEST_MODE=1 disables it in env.js),
//   - DATABASE_URL / SUPABASE_* are removed from the environment,
//   - the harness refuses any database URL that isn't 127.0.0.1.
// Usage: npm run test:api   (optionally: npm run test:api -- test/api/rules.api.js)
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const here = path.dirname(fileURLToPath(import.meta.url));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-api-test-pg-'));
const port = await freePort();
const pg = new EmbeddedPostgres({
  databaseDir: dataDir, user: 'postgres', password: 'test-only', port, persistent: false, onLog: () => {},
});

let code = 1;
try {
  await pg.initialise();
  await pg.start();

  const env = { ...process.env };
  for (const k of ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_BUCKET', 'JWT_SECRET']) delete env[k];
  Object.assign(env, {
    PO_TEST_MODE: '1',
    TEST_PG_ADMIN_URL: `postgres://postgres:test-only@127.0.0.1:${port}/postgres`,
    LOG_LEVEL: 'silent',
    NODE_ENV: 'test',
    BCRYPT_ROUNDS: '4',
  });

  const files = process.argv.slice(2).length
    ? process.argv.slice(2)
    : fs.readdirSync(here).filter((f) => f.endsWith('.api.js')).sort().map((f) => path.join(here, f));

  code = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=4', ...files], { env, stdio: 'inherit' });
    child.on('exit', (c) => resolve(c ?? 1));
  });
} catch (err) {
  console.error('Test database could not be started:', err.message);
} finally {
  await pg.stop().catch(() => {});
  fs.rmSync(dataDir, { recursive: true, force: true });
}
process.exitCode = code;
