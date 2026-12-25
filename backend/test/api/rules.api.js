// The specific rules called out in the brief and the test plan, one test each,
// against a real (throwaway) Postgres and local fake storage.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, validPo, PDF } from './harness.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); });

test('lead1 cannot approve or reject their own PO (403), whatever their roles', async () => {
  const id = await t.poInState('lead1', 'SUBMITTED');
  const a = await t.approve('lead1', id);
  assert.equal(a.status, 403);
  assert.equal(a.body.error, "You can't approve or reject a PO you created.");
  assert.equal((await t.reject('lead1', id)).status, 403);
  const s = await t.dbState(id);
  assert.equal(s.status, 'SUBMITTED');
  assert.deepEqual(s.history.map((h) => h.action), ['SUBMIT']);
  // ...but lead1 CAN decide someone else's PO.
  const other = await t.poInState('creator1', 'SUBMITTED');
  assert.equal((await t.approve('lead1', other)).status, 200);
});

test('approving an already approved PO a second time -> 409, still one APPROVE entry', async () => {
  const id = await t.poInState('creator1', 'APPROVED');
  for (const who of ['approver1', 'lead1']) {
    const r = await t.approve(who, id);
    assert.equal(r.status, 409, who);
    assert.match(r.body.error, /not waiting for a decision/);
  }
  assert.equal((await t.reject('approver1', id)).status, 409);
  const s = await t.dbState(id);
  assert.equal(s.status, 'APPROVED');
  assert.equal(s.history.filter((h) => h.action === 'APPROVE').length, 1);
});

test('two people approving the same PO at the same moment: exactly one wins', async () => {
  const id = await t.poInState('creator2', 'SUBMITTED');
  const [a, b] = await Promise.all([t.approve('approver1', id), t.approve('lead1', id)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const s = await t.dbState(id);
  assert.equal(s.status, 'APPROVED');
  assert.equal(s.history.filter((h) => h.action === 'APPROVE').length, 1);
});

test('rejecting without a reason -> 400 (missing, empty, spaces, wrong type, wrong key)', async () => {
  const id = await t.poInState('creator1', 'SUBMITTED');
  for (const body of [{}, { reason: '' }, { reason: '   \n\t ' }, { reason: null }, { reason: 7 }, { reason: ['x'] }, { remark: 'used the wrong field' }]) {
    const r = await t.req('post', `/api/pos/${id}/reject`, 'approver1').send(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.field, 'reason');
  }
  const s = await t.dbState(id);
  assert.equal(s.status, 'SUBMITTED');
  assert.equal(s.history.length, 1);
  const ok = await t.reject('approver1', id, { reason: '  Rate for MC-001 should be ₹115  ' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.po.rejection.reason, 'Rate for MC-001 should be ₹115');
});

test('editing a submitted PO -> 409 (fields and PDF), nothing changes, no file left behind', async () => {
  const id = await t.poInState('creator1', 'SUBMITTED');
  const before = await t.dbState(id);
  const filesBefore = t.fakeStorage.files.size;
  const r1 = await t.edit('creator1', id, validPo({ po_number: before.po_number, vendor_name: 'Someone Else Ltd' }));
  assert.equal(r1.status, 409);
  const r2 = await t.edit('creator1', id, validPo({ po_number: before.po_number }), PDF);
  assert.equal(r2.status, 409);
  const after = await t.dbState(id);
  assert.equal(after.vendor_name, 'ABC Industries');
  assert.equal(after.pdf_path, before.pdf_path);
  assert.equal(after.updated_at.getTime(), before.updated_at.getTime());
  assert.equal(t.fakeStorage.files.size, filesBefore);
  // Same for APPROVED.
  const ap = await t.poInState('creator1', 'APPROVED');
  assert.equal((await t.edit('creator1', ap, validPo({ po_number: (await t.dbState(ap)).po_number }))).status, 409);
});

test('creating a PO with a duplicate PO number -> 409, no owner info, upload removed', async () => {
  const first = await t.createDraft('creator1', validPo({ po_number: 'PO-DUP-001' }));
  assert.equal(first.status, 201);
  for (const [who, num] of [['creator1', 'PO-DUP-001'], ['creator2', 'po-dup-001'], ['lead1', '  PO-DUP-001  ']]) {
    const files = t.fakeStorage.files.size;
    const r = await t.createDraft(who, validPo({ po_number: num }));
    assert.equal(r.status, 409, `${who} ${num}`);
    assert.deepEqual(r.body, { error: 'This PO number already exists', field: 'po_number' });
    assert.equal(t.fakeStorage.files.size, files, 'uploaded PDF was removed again');
  }
  const count = await t.pool.query("SELECT count(*) AS n FROM purchase_orders WHERE po_number = 'PO-DUP-001'");
  assert.equal(count.rows[0].n, 1);
});

test('uploading a fake PDF -> 400, nothing stored', async () => {
  const fakes = {
    'PNG renamed to .pdf': Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(500)]),
    'text file': Buffer.from('Purchase order PO-2026-001 total 124500 '.repeat(10)),
    'HTML page': Buffer.from('<!doctype html><html><body>%PDF-1.4 is not at the start</body></html>'.padEnd(2000, ' ')),
    'truncated PDF (no %%EOF)': PDF.subarray(0, 40),
    'empty file': Buffer.alloc(0),
    'ZIP/DOCX': Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(300)]),
  };
  for (const [label, buf] of Object.entries(fakes)) {
    const files = t.fakeStorage.files.size;
    const r = await t.createDraft('creator1', validPo(), { file: buf, filename: 'po.pdf' });
    assert.equal(r.status, 400, label);
    assert.equal(r.body.field, 'pdf', label);
    assert.equal(t.fakeStorage.files.size, files, label);
  }
});

test('uploading a file larger than 5 MB -> 413; exactly 5 MB is accepted', async () => {
  const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(5 * 1024 * 1024), Buffer.from('\n%%EOF')]);
  const files = t.fakeStorage.files.size;
  const r = await t.createDraft('creator1', validPo(), { file: big });
  assert.equal(r.status, 413);
  assert.equal(r.body.error, 'The PDF must be 5 MB or smaller.');
  assert.equal(t.fakeStorage.files.size, files);
  const exact = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(5 * 1024 * 1024 - 9 - 6), Buffer.from('\n%%EOF')]);
  assert.equal(exact.length, 5 * 1024 * 1024);
  assert.equal((await t.createDraft('creator1', validPo(), { file: exact })).status, 201);
});

test("accessing another creator's PO -> 404 for view, PDF, edit and submit", async () => {
  const id = await t.poInState('creator1', 'DRAFT');
  const v = await t.view('creator2', id);
  assert.equal(v.status, 404);
  assert.deepEqual(v.body, { error: 'Purchase order not found.' });
  assert.equal((await t.req('get', `/api/pos/${id}/pdf`, 'creator2')).status, 404);
  assert.equal((await t.edit('creator2', id, validPo())).status, 404);
  assert.equal((await t.submit('creator2', id)).status, 404);
  const list = await t.req('get', '/api/pos', 'creator2');
  assert.ok(!list.body.pos.some((p) => p.id === id));
  // Same answer as for an id that doesn't exist at all: nothing leaks.
  const missing = await t.view('creator2', '00000000-0000-4000-8000-000000000000');
  assert.deepEqual(missing.body, v.body);
});

test('accessing drafts as an approver -> 404 (view, PDF, queue, approve, reject)', async () => {
  const id = await t.poInState('creator1', 'DRAFT');
  for (const who of ['approver1', 'lead1']) {
    assert.equal((await t.view(who, id)).status, 404, who);
    assert.equal((await t.req('get', `/api/pos/${id}/pdf`, who)).status, 404, who);
    assert.equal((await t.approve(who, id)).status, 404, who);
    assert.equal((await t.reject(who, id)).status, 404, who);
    const q = await t.req('get', '/api/approvals', who);
    assert.ok(!q.body.pos.some((p) => p.id === id), who);
  }
  // Once submitted, approvers can see it.
  await t.submit('creator1', id);
  assert.equal((await t.view('approver1', id)).status, 200);
});

test('approver1 cannot create, edit or submit POs (403)', async () => {
  assert.equal((await t.createDraft('approver1', validPo())).status, 403);
  const id = await t.poInState('creator1', 'REJECTED');
  assert.equal((await t.edit('approver1', id, validPo())).status, 403);
  assert.equal((await t.submit('approver1', id)).status, 403);
});

test('creators cannot approve or reject anything (403), even other people\'s submitted POs', async () => {
  const id = await t.poInState('creator2', 'SUBMITTED');
  for (const who of ['creator1', 'creator2']) {
    assert.equal((await t.approve(who, id)).status, 403, who);
    assert.equal((await t.reject(who, id)).status, 403, who);
  }
  assert.equal((await t.req('get', '/api/approvals', 'creator1')).status, 403);
});

test('submit re-runs all checks on stored values; browser-sent values are ignored', async () => {
  const created = await t.createDraft('creator1', validPo({ total: '₹1,42,500.00' }));
  const id = created.body.po.id;
  const r = await t.submit('creator1', id, { total: '1,24,500', total_paise: 12450000, status: 'APPROVED', line_items: [] });
  assert.equal(r.status, 422);
  assert.deepEqual(r.body.issues.map((i) => i.code), ['total_mismatch']);
  const s = await t.dbState(id);
  assert.equal(s.status, 'DRAFT');
  assert.equal(s.total_paise, 14250000);
  assert.equal(s.history.length, 0);
  // Each check blocks a submit on its own.
  const cases = {
    'missing date': { po_date: null },
    'missing vendor': { vendor_name: '' },
    'missing total': { total: '' },
    'zero quantity': { line_items: [{ sku: 'A', quantity: '0', unit_price: '10', line_total: '0' }], total: '0.01' },
    'negative price': { line_items: [{ sku: 'A', quantity: '1', unit_price: '-10', line_total: '-10' }], total: '10' },
    'line maths off by more than ₹1': { line_items: [{ sku: 'A', quantity: '2', unit_price: '10', line_total: '21.01' }], total: '21.01' },
    'no line items': { line_items: [] },
  };
  for (const [label, over] of Object.entries(cases)) {
    const c = await t.createDraft('creator1', validPo(over));
    assert.equal(c.status, 201, label);
    const s2 = await t.submit('creator1', c.body.po.id);
    assert.equal(s2.status, 422, label);
  }
  // ₹1 tolerance is accepted.
  const within = await t.createDraft('creator1', validPo({ line_items: [{ sku: 'A', quantity: '2', unit_price: '10', line_total: '21.00' }], total: '20.00' }));
  assert.equal((await t.submit('creator1', within.body.po.id)).status, 200);
});
