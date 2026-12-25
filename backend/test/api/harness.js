// Per-test-file setup: a fresh, empty database (all migrations applied) in
// the throwaway local Postgres, the four users from the brief, a local fake
// Storage server, and the real app wired to them. Nothing here reads .env.
import crypto from 'node:crypto';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import request from 'supertest';

if (process.env.PO_TEST_MODE !== '1') {
  throw new Error('API tests must be started with `npm run test:api` (throwaway database), never directly.');
}
for (const k of ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
  if (process.env[k]) throw new Error(`Refusing to run: ${k} is set in the test environment.`);
}
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

const { createApp } = await import('../../src/app.js');
const { createUserRepo } = await import('../../src/repositories/users.js');
const { createPoRepo } = await import('../../src/repositories/pos.js');
const { createStorage } = await import('../../src/lib/storage.js');
const { migrate } = await import('../../src/lib/migrations.js');
const { startFakeStorage } = await import('./fakeStorageServer.js');

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL;
function assertLocal(url) {
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`Refusing to use a non-local database: ${host}`);
}

export const USERS = {
  creator1: { isCreator: true, isApprover: false },
  creator2: { isCreator: true, isApprover: false },
  approver1: { isCreator: false, isApprover: true },
  lead1: { isCreator: true, isApprover: true },
};
export const ALL_USERS = Object.keys(USERS);
export const password = (u) => `test-password-${u}`;

// A small but real PDF.
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

let poCounter = 0;
export const validPo = (over = {}) => ({
  po_number: `PO-T-${process.pid}-${++poCounter}`,
  po_date: '2026-11-15',
  vendor_name: 'ABC Industries',
  total: '₹1,24,500.00',
  line_items: [
    { sku: 'MC-001', description: 'Body Wash 200ml', quantity: '500', unit_price: '₹120.00', line_total: '₹60,000.00' },
    { sku: 'MC-014', description: 'Coffee Face Scrub 100g', quantity: '300', unit_price: '₹95.00', line_total: '₹28,500.00' },
    { sku: 'HY-203', description: 'Sunscreen SPF50 50ml', quantity: '200', unit_price: '₹180.00', line_total: '₹36,000.00' },
  ],
  ...over,
});

export async function setup({ rateLimit, frontendDist, extractLimit } = {}) {
  assertLocal(ADMIN_URL);
  const dbName = `po_test_${crypto.randomBytes(5).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  assertLocal(url.toString());
  const pool = new pg.Pool({ connectionString: url.toString(), max: 10 });
  await migrate(pool);

  const ids = {};
  for (const [username, r] of Object.entries(USERS)) {
    const { rows } = await pool.query(
      `INSERT INTO users (username, full_name, password_hash, is_creator, is_approver)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [username, username.replace(/(\d)/, ' $1').replace(/^./, (c) => c.toUpperCase()), await bcrypt.hash(password(username), 4), r.isCreator, r.isApprover],
    );
    ids[username] = rows[0].id;
  }

  const fakeStorage = await startFakeStorage();
  const storage = createStorage({ url: fakeStorage.url, key: fakeStorage.key, bucket: fakeStorage.bucket });
  const app = createApp({
    checkDb: async () => { await pool.query('SELECT 1'); },
    users: createUserRepo(() => pool),
    pos: createPoRepo(() => pool),
    storage,
    frontendDist: frontendDist ?? '/nonexistent',
    rateLimit,
    extractLimit,
  });

  // Log every user in through the real login endpoint.
  const cookies = {};
  for (const u of ALL_USERS) {
    const res = await request(app).post('/api/auth/login').send({ username: u, password: password(u) });
    if (res.status !== 200) throw new Error(`login ${u} failed: ${res.status}`);
    cookies[u] = res.headers['set-cookie'][0].split(';')[0];
  }

  const api = {
    app, pool, ids, cookies, fakeStorage, dbName,

    // Raw request helper: who = username or null (anonymous).
    req(method, path, who) {
      const r = request(app)[method](path);
      if (who) r.set('Cookie', cookies[who]);
      return r;
    },

    async createDraft(owner, data = validPo(), { file = PDF, filename = 'po.pdf' } = {}) {
      const r = api.req('post', '/api/pos', owner).field('data', typeof data === 'string' ? data : JSON.stringify(data));
      if (file) r.attach('pdf', file, { filename, contentType: 'application/pdf' });
      return r;
    },
    edit(who, id, data, file) {
      const r = api.req('put', `/api/pos/${id}`, who).field('data', JSON.stringify(data));
      if (file) r.attach('pdf', file, { filename: 'replacement.pdf', contentType: 'application/pdf' });
      return r;
    },
    submit: (who, id, body = {}) => api.req('post', `/api/pos/${id}/submit`, who).send(body),
    approve: (who, id, body = {}) => api.req('post', `/api/pos/${id}/approve`, who).send(body),
    reject: (who, id, body = { reason: 'Rate looks wrong' }) => api.req('post', `/api/pos/${id}/reject`, who).send(body),
    view: (who, id) => api.req('get', `/api/pos/${id}`, who),

    // Builds a PO owned by `owner` in `state`, through the real API only.
    async poInState(owner, state, data = validPo()) {
      const created = await api.createDraft(owner, data);
      if (created.status !== 201) throw new Error(`create failed: ${created.status} ${created.text}`);
      const id = created.body.po.id;
      if (state === 'DRAFT') return id;
      await expectStatus(api.submit(owner, id), 200);
      if (state === 'SUBMITTED') return id;
      const decider = owner === 'approver1' ? 'lead1' : 'approver1';
      if (state === 'APPROVED') await expectStatus(api.approve(decider, id), 200);
      else if (state === 'REJECTED') await expectStatus(api.reject(decider, id), 200);
      else throw new Error(`unknown state ${state}`);
      return id;
    },

    async dbState(id) {
      const po = (await pool.query('SELECT status, po_number, total_paise, vendor_name, pdf_path, updated_at FROM purchase_orders WHERE id = $1', [id])).rows[0];
      const history = (await pool.query('SELECT action, from_status, to_status, actor_id, remark, created_at FROM po_history WHERE po_id = $1 ORDER BY id', [id])).rows;
      return { ...po, history };
    },

    async close() {
      await pool.end();
      await fakeStorage.close();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
  return api;
}

async function expectStatus(promise, status) {
  const res = await promise;
  if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${res.text}`);
  return res;
}
