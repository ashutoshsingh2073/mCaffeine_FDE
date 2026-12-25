// PDFs: storage behaviour, clean-up on failure, signed URLs, data round trip.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, validPo, PDF } from './harness.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); });

const pathOf = async (id) => (await t.pool.query('SELECT pdf_path FROM purchase_orders WHERE id = $1', [id])).rows[0].pdf_path;

test('draft is stored with integer paise, the exact date and extraction_method manual', async () => {
  const r = await t.createDraft('creator1', validPo({ po_number: 'PO-ROUNDTRIP', po_date: '2026-03-31' }), { filename: 'sample_1_digital.pdf' });
  assert.equal(r.status, 201);
  const row = (await t.pool.query(
    `SELECT po_date::text AS d, total_paise, pg_typeof(total_paise)::text AS t, extraction_method, status, pdf_filename
       FROM purchase_orders WHERE id = $1`, [r.body.po.id])).rows[0];
  assert.deepEqual(row, { d: '2026-03-31', total_paise: 12450000, t: 'bigint', extraction_method: 'manual', status: 'DRAFT', pdf_filename: 'sample_1_digital.pdf' });
  assert.equal(r.body.po.po_date, '2026-03-31');
  const lines = (await t.pool.query('SELECT quantity::text AS q, unit_price_paise, line_total_paise FROM po_line_items WHERE po_id = $1 ORDER BY line_no', [r.body.po.id])).rows;
  assert.deepEqual(lines[0], { q: '500.000', unit_price_paise: 12000, line_total_paise: 6000000 });
});

test('PDF stored under a random name in the (test) bucket; content intact', async () => {
  const r = await t.createDraft('creator1', validPo());
  const p = await pathOf(r.body.po.id);
  assert.match(p, /^pos\/[0-9a-f-]{36}\.pdf$/);
  assert.ok(t.fakeStorage.files.get(p).equals(PDF));
  assert.equal(r.body.po.pdf_path, undefined, 'internal path never exposed');
});

test('PO number and PDF are the only hard requirements for a draft', async () => {
  assert.equal((await t.createDraft('creator1', validPo({ po_number: '' }))).body.field, 'po_number');
  assert.equal((await t.createDraft('creator1', validPo(), { file: null })).body.field, 'pdf');
  const minimal = await t.createDraft('creator1', { po_number: 'PO-MINIMAL', line_items: [] });
  assert.equal(minimal.status, 201);
  assert.equal(minimal.body.po.checks.ready_to_submit, false);
});

test('signed URL: owner gets a 60 s link that downloads the PDF; bucket is private', async () => {
  const id = (await t.createDraft('creator1', validPo())).body.po.id;
  const r = await t.req('get', `/api/pos/${id}/pdf`, 'creator1');
  assert.equal(r.status, 302);
  const url = new URL(r.headers.location);
  assert.equal(url.origin, t.fakeStorage.url, 'points at the TEST storage, never Supabase');
  const claims = JSON.parse(Buffer.from(url.searchParams.get('token').split('.')[0], 'base64url'));
  assert.ok(claims.exp - Date.now() / 1000 <= 60 && claims.exp - Date.now() / 1000 > 50);
  const file = await fetch(url);
  assert.equal(file.status, 200);
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(PDF));
  const p = await pathOf(id);
  assert.ok((await fetch(`${t.fakeStorage.url}/storage/v1/object/public/${t.fakeStorage.bucket}/${p}`)).status >= 400);
});

test('storage down during upload -> 502 friendly, no PO row created', async () => {
  t.fakeStorage.state.failUploads = true;
  try {
    const r = await t.createDraft('creator1', validPo({ po_number: 'PO-STORAGE-DOWN' }));
    assert.equal(r.status, 502);
    assert.match(r.body.error, /Could not store the PDF/);
  } finally {
    t.fakeStorage.state.failUploads = false;
  }
  assert.equal((await t.pool.query("SELECT count(*) AS n FROM purchase_orders WHERE po_number = 'PO-STORAGE-DOWN'")).rows[0].n, 0);
});

test('database refuses after upload (duplicate) -> uploaded file removed again', async () => {
  await t.createDraft('creator1', validPo({ po_number: 'PO-CLEANUP' }));
  const before = new Set(t.fakeStorage.files.keys());
  const r = await t.createDraft('creator2', validPo({ po_number: 'PO-CLEANUP' }));
  assert.equal(r.status, 409);
  assert.deepEqual(new Set(t.fakeStorage.files.keys()), before);
  assert.ok(t.fakeStorage.state.requests.some((x) => x.startsWith('DELETE ')), 'a delete was sent to storage');
});

test('replace PDF on a draft: new file stored, DB updated, old file deleted', async () => {
  const id = (await t.createDraft('creator1', validPo())).body.po.id;
  const oldPath = await pathOf(id);
  const num = (await t.dbState(id)).po_number;
  const newPdf = Buffer.from(PDF.toString().replace('%%EOF', '% v2\n%%EOF'));
  const r = await t.edit('creator1', id, validPo({ po_number: num }), newPdf);
  assert.equal(r.status, 200);
  assert.equal(r.body.po.pdf.filename, 'replacement.pdf');
  const newPath = await pathOf(id);
  assert.notEqual(newPath, oldPath);
  assert.ok(!t.fakeStorage.files.has(oldPath));
  assert.ok(t.fakeStorage.files.get(newPath).equals(newPdf));
});

test('edit to a PO number that exists -> 409; keeping its own number is fine', async () => {
  await t.createDraft('creator2', validPo({ po_number: 'PO-TAKEN' }));
  const id = (await t.createDraft('creator1', validPo({ po_number: 'PO-MINE' }))).body.po.id;
  const files = t.fakeStorage.files.size;
  const r = await t.edit('creator1', id, validPo({ po_number: 'po-taken' }), PDF);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'This PO number already exists');
  assert.equal(t.fakeStorage.files.size, files, 'replacement upload cleaned up');
  assert.equal((await t.edit('creator1', id, validPo({ po_number: 'PO-MINE', vendor_name: 'New' }))).status, 200);
});

test('every new table has row-level security on (not reachable via Supabase public API)', async () => {
  const { rows } = await t.pool.query(`
    SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`);
  assert.deepEqual(rows.filter((r) => !r.relrowsecurity), []);
  assert.deepEqual(rows.map((r) => r.relname), ['po_history', 'po_line_items', 'purchase_orders', 'revoked_sessions', 'schema_migrations', 'users']);
});
