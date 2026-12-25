import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';

process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const { createApp } = await import('../src/app.js');
const { SESSION_COOKIE, signSession } = await import('../src/lib/auth.js');
const { ID, fakeUsers, fakePos, fakeStorage, PDF, FAKE_PDF } = await import('./helpers/fakes.js');

let users, pos, storage, app;
beforeEach(() => {
  users = fakeUsers();
  pos = fakePos(users);
  storage = fakeStorage();
  app = createApp({ checkDb: async () => {}, users, pos, storage, frontendDist: '/nonexistent' });
});

const as = (who) => (who ? `${SESSION_COOKIE}=${signSession(ID[who])}` : '');
const body = (over = {}) => ({
  po_number: 'PO-2026-001', po_date: '2026-11-15', vendor_name: 'ABC Industries', total: '1,24,500.00',
  line_items: [
    { sku: 'MC-001', description: 'Body Wash 200ml', quantity: '500', unit_price: '120', line_total: '60,000' },
    { sku: 'MC-014', description: 'Coffee Face Scrub 100g', quantity: '300', unit_price: '95', line_total: '28,500' },
    { sku: 'HY-203', description: 'Sunscreen SPF50 50ml', quantity: '200', unit_price: '180', line_total: '36,000' },
  ],
  ...over,
});

function create(who, data = body(), file = PDF, name = 'po.pdf') {
  const r = request(app).post('/api/pos');
  if (who) r.set('Cookie', as(who));
  r.field('data', typeof data === 'string' ? data : JSON.stringify(data));
  if (file) r.attach('pdf', file, { filename: name, contentType: 'application/pdf' });
  return r;
}
function edit(who, id, data, file) {
  const r = request(app).put(`/api/pos/${id}`).set('Cookie', as(who)).field('data', JSON.stringify(data));
  if (file) r.attach('pdf', file, { filename: 'new.pdf', contentType: 'application/pdf' });
  return r;
}

// ---------- create ----------
test('create: a creator saves a DRAFT; money in paise, date unchanged, extraction manual', async () => {
  const res = await create('creator1');
  assert.equal(res.status, 201);
  const po = res.body.po;
  assert.equal(po.status, 'DRAFT');
  assert.equal(po.extraction_method, 'manual');
  assert.equal(po.po_date, '2026-11-15');
  assert.equal(po.total_paise, 12450000);
  assert.deepEqual(po.line_items[0], { sku: 'MC-001', description: 'Body Wash 200ml', quantity: '500', unit_price_paise: 12000, line_total_paise: 6000000 });
  assert.equal(po.checks.ready_to_submit, true);
  assert.equal(po.checks.totals_match, true);
  assert.equal(po.permissions.can_edit, true);
  assert.equal(po.pdf.filename, 'po.pdf');
  assert.equal(po.pdf_path, undefined); // internal path never exposed
  assert.equal(storage.files.size, 1);
  assert.match([...storage.files.keys()][0], /^pos\/[0-9a-f-]{36}\.pdf$/); // random name
});

test('create: 401 when not logged in, 403 for an approver without Creator role', async () => {
  assert.equal((await create(null)).status, 401);
  const res = await create('approver1');
  assert.equal(res.status, 403);
  assert.equal(storage.files.size, 0); // nothing uploaded
});

test('create: lead1 (Creator + Approver) can create', async () => {
  assert.equal((await create('lead1')).status, 201);
});

test('create: PO number and PDF are the only hard requirements', async () => {
  let res = await create('creator1', body({ po_number: '   ' }));
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'po_number');
  res = await create('creator1', body(), null);
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'pdf');
  assert.equal(storage.files.size, 0);

  // Everything else may be wrong or missing in a draft.
  res = await create('creator1', { po_number: 'PO-INCOMPLETE', total: 'abc', line_items: [{ quantity: '-1' }] });
  assert.equal(res.status, 201);
  const fields = res.body.po.checks.issues.map((i) => i.field);
  for (const f of ['po_date', 'vendor_name', 'total', 'line_items[0].quantity', 'line_items[0].unit_price']) assert.ok(fields.includes(f), f);
  assert.equal(res.body.po.checks.ready_to_submit, false);
  assert.deepEqual(res.body.input_problems.map((p) => p.field), ['total']);
});

test('create: a .pdf that is not a PDF is refused (content checked, not the name)', async () => {
  const res = await create('creator1', body(), FAKE_PDF, 'invoice.pdf');
  assert.equal(res.status, 400);
  assert.equal(res.body.field, 'pdf');
  assert.equal(storage.files.size, 0);
  // Truncated PDF (no %%EOF)
  assert.equal((await create('creator1', body(), PDF.subarray(0, 40))).status, 400);
});

test('create: over 5 MB -> 413', async () => {
  const big = Buffer.concat([PDF.subarray(0, 9), Buffer.alloc(5 * 1024 * 1024), Buffer.from('\n%%EOF')]);
  const res = await create('creator1', body(), big);
  assert.equal(res.status, 413);
  assert.equal(res.body.error, 'The PDF must be 5 MB or smaller.');
  assert.equal(storage.files.size, 0);
});

test('create: exactly 5 MB is accepted', async () => {
  const exact = Buffer.concat([PDF.subarray(0, 9), Buffer.alloc(5 * 1024 * 1024 - 9 - 6), Buffer.from('\n%%EOF')]);
  assert.equal(exact.length, 5 * 1024 * 1024);
  assert.equal((await create('creator1', body(), exact)).status, 201);
});

test('create: bad "data" field -> 400, friendly', async () => {
  assert.equal((await create('creator1', '{not json')).status, 400);
  assert.equal((await create('creator1', '[1,2]')).status, 400);
  const r = request(app).post('/api/pos').set('Cookie', as('creator1')).attach('pdf', PDF, 'po.pdf');
  assert.equal((await r).status, 400); // no data field
});

test('duplicate PO number -> 409 "This PO number already exists", no owner info, upload cleaned up', async () => {
  assert.equal((await create('creator1')).status, 201);
  const res = await create('creator2', body({ po_number: ' po-2026-001 ' })); // other case/spacing
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: 'This PO number already exists', field: 'po_number' });
  assert.doesNotMatch(JSON.stringify(res.body), /creator1|ABC|11111111/);
  assert.equal(storage.files.size, 1); // creator2's upload was deleted again
});

test('database failure after upload -> uploaded PDF is deleted, user sees a friendly 500', async () => {
  pos.failNextWrite = new Error('connection reset');
  const res = await create('creator1');
  assert.equal(res.status, 500);
  assert.equal(res.body.error, 'Something went wrong. Please try again.');
  assert.equal(storage.files.size, 0);
});

test('storage failure -> 502 with a friendly message, nothing saved', async () => {
  storage.failUpload = true;
  const res = await create('creator1');
  assert.equal(res.status, 502);
  assert.match(res.body.error, /Could not store the PDF/);
  assert.equal(pos.rows.size, 0);
});

// ---------- read ----------
test('list: each creator sees only their own POs', async () => {
  await create('creator1');
  await create('creator2', body({ po_number: 'PO-C2' }));
  const r1 = await request(app).get('/api/pos').set('Cookie', as('creator1'));
  assert.deepEqual(r1.body.pos.map((p) => p.po_number), ['PO-2026-001']);
  const r2 = await request(app).get('/api/pos').set('Cookie', as('creator2'));
  assert.deepEqual(r2.body.pos.map((p) => p.po_number), ['PO-C2']);
  assert.equal((await request(app).get('/api/pos')).status, 401);
});

test("open: someone else's PO by id -> 404 (creator2, and approvers for a DRAFT)", async () => {
  const id = (await create('creator1')).body.po.id;
  assert.equal((await request(app).get(`/api/pos/${id}`).set('Cookie', as('creator1'))).status, 200);
  for (const who of ['creator2', 'approver1', 'lead1']) {
    const res = await request(app).get(`/api/pos/${id}`).set('Cookie', as(who));
    assert.equal(res.status, 404, who);
    assert.deepEqual(res.body, { error: 'Purchase order not found.' });
  }
  assert.equal((await request(app).get('/api/pos/not-a-uuid').set('Cookie', as('creator1'))).status, 404);
  assert.equal((await request(app).get(`/api/pos/${id}`)).status, 401);
});

test('approvers can view (not edit) a SUBMITTED PO of another creator', async () => {
  const id = (await create('creator1')).body.po.id;
  pos.rows.get(id).status = 'SUBMITTED'; // submit flow comes later
  const res = await request(app).get(`/api/pos/${id}`).set('Cookie', as('approver1'));
  assert.equal(res.status, 200);
  assert.equal(res.body.po.permissions.can_edit, false);
  assert.equal((await request(app).get(`/api/pos/${id}`).set('Cookie', as('creator2'))).status, 404);
});

// ---------- PDF ----------
test('pdf: owner gets a 302 to a 60-second signed URL; others get 404 and no URL', async () => {
  const id = (await create('creator1')).body.po.id;
  const res = await request(app).get(`/api/pos/${id}/pdf`).set('Cookie', as('creator1'));
  assert.equal(res.status, 302);
  assert.match(res.headers.location, /^https:\/\/storage\.example\/sign\/pos\/.+\?expires=60$/);
  for (const who of ['creator2', 'approver1']) {
    const r = await request(app).get(`/api/pos/${id}/pdf`).set('Cookie', as(who));
    assert.equal(r.status, 404, who);
    assert.equal(r.headers.location, undefined);
  }
  assert.equal((await request(app).get(`/api/pos/${id}/pdf`)).status, 401);
});

// ---------- edit ----------
test('edit: keeping the same PO number is fine; values are corrected', async () => {
  const id = (await create('creator1', body({ total: '1,42,500' }))).body.po.id;
  const res = await edit('creator1', id, body());
  assert.equal(res.status, 200);
  assert.equal(res.body.po.total_paise, 12450000);
  assert.equal(res.body.po.checks.totals_match, true);
});

test("edit: changing to another PO's number -> 409; new PDF cleaned up", async () => {
  await create('creator1', body({ po_number: 'PO-A' }));
  const id = (await create('creator1', body({ po_number: 'PO-B' }))).body.po.id;
  const res = await edit('creator1', id, body({ po_number: 'po-a' }), PDF);
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'This PO number already exists');
  assert.equal(storage.files.size, 2); // the replacement upload was removed
});

test('edit: replacing the PDF deletes the old file only after the DB points at the new one', async () => {
  const id = (await create('creator1')).body.po.id;
  const oldPath = pos.rows.get(id).pdf_path;
  const res = await edit('creator1', id, body(), PDF);
  assert.equal(res.status, 200);
  assert.equal(res.body.po.pdf.filename, 'new.pdf');
  const newPath = pos.rows.get(id).pdf_path;
  assert.notEqual(newPath, oldPath);
  assert.deepEqual([...storage.files.keys()], [newPath]);
});

test('edit: DB failure keeps the old PDF and removes the new one', async () => {
  const id = (await create('creator1')).body.po.id;
  const oldPath = pos.rows.get(id).pdf_path;
  pos.failNextWrite = new Error('boom');
  assert.equal((await edit('creator1', id, body(), PDF)).status, 500);
  assert.deepEqual([...storage.files.keys()], [oldPath]);
});

test('edit: other users cannot edit, and nothing is uploaded for them', async () => {
  const id = (await create('creator1')).body.po.id;
  assert.equal((await edit('creator2', id, body(), PDF)).status, 404);
  assert.equal((await edit('approver1', id, body(), PDF)).status, 403); // no Creator role
  pos.rows.get(id).status = 'SUBMITTED';
  assert.equal((await edit('lead1', id, body(), PDF)).status, 403); // can view, but not the creator
  assert.equal(storage.files.size, 1);
});

test('edit: SUBMITTED and APPROVED are locked (409); REJECTED is editable', async () => {
  const id = (await create('creator1')).body.po.id;
  for (const status of ['SUBMITTED', 'APPROVED']) {
    pos.rows.get(id).status = status;
    const res = await edit('creator1', id, body(), PDF);
    assert.equal(res.status, 409, status);
    assert.match(res.body.error, /can no longer be edited/);
  }
  assert.equal(storage.files.size, 1);
  pos.rows.get(id).status = 'REJECTED';
  assert.equal((await edit('creator1', id, body())).status, 200);
});

test('edit: a status change between the first check and the write is caught under the lock', async () => {
  const id = (await create('creator1')).body.po.id;
  const realUpdate = pos.updateContents;
  pos.updateContents = (...args) => { pos.rows.get(id).status = 'SUBMITTED'; return realUpdate(...args); };
  const res = await edit('creator1', id, body(), PDF);
  assert.equal(res.status, 409);
  assert.equal(storage.files.size, 1); // the new upload was removed
});
