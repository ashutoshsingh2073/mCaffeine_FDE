import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';

process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
const { createApp } = await import('../src/app.js');
const { SESSION_COOKIE, signSession } = await import('../src/lib/auth.js');
const { ID, fakeUsers, fakePos, fakeStorage, PDF } = await import('./helpers/fakes.js');

let users, pos, storage, app;
beforeEach(() => {
  users = fakeUsers();
  pos = fakePos(users);
  storage = fakeStorage();
  app = createApp({ checkDb: async () => {}, users, pos, storage, frontendDist: '/nonexistent' });
});

const as = (who) => `${SESSION_COOKIE}=${signSession(ID[who])}`;
const good = (num = 'PO-1', over = {}) => ({
  po_number: num, po_date: '2026-11-15', vendor_name: 'ABC Industries', total: '1,24,500',
  line_items: [
    { sku: 'MC-001', description: 'Body Wash', quantity: '500', unit_price: '120', line_total: '60,000' },
    { sku: 'MC-014', description: 'Scrub', quantity: '300', unit_price: '95', line_total: '28,500' },
    { sku: 'HY-203', description: 'Sunscreen', quantity: '200', unit_price: '180', line_total: '36,000' },
  ],
  ...over,
});
async function draft(who, data = good()) {
  const res = await request(app).post('/api/pos').set('Cookie', as(who)).field('data', JSON.stringify(data)).attach('pdf', PDF, 'po.pdf');
  assert.equal(res.status, 201);
  return res.body.po.id;
}
const post = (who, path, body = {}) => {
  const r = request(app).post(path);
  if (who) r.set('Cookie', as(who));
  return r.send(body);
};
const submit = (who, id, body) => post(who, `/api/pos/${id}/submit`, body);
const approve = (who, id, body) => post(who, `/api/pos/${id}/approve`, body);
const reject = (who, id, body) => post(who, `/api/pos/${id}/reject`, body);
const view = (who, id) => request(app).get(`/api/pos/${id}`).set('Cookie', as(who));

// ---------- submit ----------
test('creator submits own valid draft: DRAFT -> SUBMITTED, one SUBMIT history entry', async () => {
  const id = await draft('creator1');
  const res = await submit('creator1', id, { remark: 'Please approve' });
  assert.equal(res.status, 200);
  assert.equal(res.body.po.status, 'SUBMITTED');
  assert.ok(res.body.po.submitted_at);
  assert.equal(res.body.po.history.length, 1);
  const h = res.body.po.history[0];
  assert.equal(h.action, 'SUBMIT');
  assert.equal(h.by.username, 'creator1');
  assert.equal(h.remark, 'Please approve');
  assert.ok(h.at);
  assert.deepEqual(res.body.po.permissions, { can_edit: false, can_submit: false, can_decide: false });
});

test('submit re-runs every check on the STORED values and blocks invalid POs (422)', async () => {
  const id = await draft('creator1', good('PO-BAD', { total: '1,42,500' }));
  const res = await submit('creator1', id);
  assert.equal(res.status, 422);
  assert.match(res.body.error, /must be fixed/);
  assert.deepEqual(res.body.issues.map((i) => i.code), ['total_mismatch']);
  assert.equal(pos.rows.get(id).status, 'DRAFT');
  assert.equal(pos.history.length, 0);
});

test('submit ignores any PO values sent by the browser', async () => {
  const id = await draft('creator1', good('PO-BAD2', { total: '1,42,500' }));
  // Try to sneak correct-looking values into the submit call: ignored.
  const res = await submit('creator1', id, { total: '1,24,500', total_paise: 12450000, line_items: [], status: 'APPROVED' });
  assert.equal(res.status, 422);
  assert.equal(pos.rows.get(id).total_paise, 14250000);
});

test('incomplete drafts (no lines) cannot be submitted', async () => {
  const id = await draft('creator1', { po_number: 'PO-EMPTY', line_items: [] });
  const res = await submit('creator1', id);
  assert.equal(res.status, 422);
  assert.ok(res.body.issues.some((i) => i.message === 'Line items not checked'));
});

test("submit: other creator -> 404, approver1 -> 403, anonymous -> 401, twice -> 409", async () => {
  const id = await draft('creator1');
  assert.equal((await submit('creator2', id)).status, 404);
  assert.equal((await submit('approver1', id)).status, 403);
  assert.equal((await post(null, `/api/pos/${id}/submit`)).status, 401);
  assert.equal((await submit('creator1', id)).status, 200);
  const again = await submit('creator1', id);
  assert.equal(again.status, 409);
  assert.equal(pos.history.length, 1);
});

// ---------- visibility ----------
test('approvers never see drafts; they see SUBMITTED POs from all creators', async () => {
  const d1 = await draft('creator1', good('PO-D1'));
  const d2 = await draft('creator2', good('PO-D2'));
  assert.equal((await view('approver1', d1)).status, 404);
  await submit('creator2', d2);
  assert.equal((await view('approver1', d2)).status, 200);
  assert.equal((await view('lead1', d2)).status, 200);
  assert.equal((await view('creator1', d2)).status, 404); // creators still only see their own
  const q = await request(app).get('/api/approvals').set('Cookie', as('approver1'));
  assert.deepEqual(q.body.pos.map((p) => p.po_number), ['PO-D2']);
});

test('queue: oldest submitted first, excludes the approver\'s own POs, 403 for creators', async () => {
  const a = await draft('creator1', good('PO-A'));
  const b = await draft('creator2', good('PO-B'));
  const own = await draft('lead1', good('PO-LEAD'));
  await submit('creator2', b);
  await submit('creator1', a);
  await submit('lead1', own);
  const q1 = await request(app).get('/api/approvals').set('Cookie', as('approver1'));
  assert.deepEqual(q1.body.pos.map((p) => p.po_number), ['PO-B', 'PO-A', 'PO-LEAD']);
  const q2 = await request(app).get('/api/approvals').set('Cookie', as('lead1'));
  assert.deepEqual(q2.body.pos.map((p) => p.po_number), ['PO-B', 'PO-A']);
  assert.equal((await request(app).get('/api/approvals').set('Cookie', as('creator1'))).status, 403);
  assert.equal((await request(app).get('/api/approvals')).status, 401);
});

// ---------- approve / reject ----------
test('approver1 approves: SUBMITTED -> APPROVED, history SUBMIT + APPROVE', async () => {
  const id = await draft('creator1');
  await submit('creator1', id);
  const res = await approve('approver1', id, { remark: 'OK' });
  assert.equal(res.status, 200);
  assert.equal(res.body.po.status, 'APPROVED');
  assert.deepEqual(res.body.po.history.map((h) => `${h.action}:${h.by.username}`), ['SUBMIT:creator1', 'APPROVE:approver1']);
});

test('creators cannot approve or reject -> 403 (even someone else\'s submitted PO)', async () => {
  const id = await draft('creator2');
  await submit('creator2', id);
  assert.equal((await approve('creator1', id)).status, 403);
  assert.equal((await reject('creator1', id, { reason: 'x' })).status, 403);
  assert.equal((await approve('creator2', id)).status, 403); // their own, no Approver role
  assert.equal(pos.rows.get(id).status, 'SUBMITTED');
});

test('lead1 can never approve or reject their own PO -> 403; can decide others\' POs', async () => {
  const own = await draft('lead1', good('PO-L'));
  await submit('lead1', own);
  const a = await approve('lead1', own);
  assert.equal(a.status, 403);
  assert.match(a.body.error, /you created/);
  assert.equal((await reject('lead1', own, { reason: 'self' })).status, 403);
  assert.equal(pos.rows.get(own).status, 'SUBMITTED');
  assert.equal((await view('lead1', own)).body.po.permissions.can_decide, false);

  const other = await draft('creator1', good('PO-C'));
  await submit('creator1', other);
  assert.equal((await view('lead1', other)).body.po.permissions.can_decide, true);
  assert.equal((await approve('lead1', other)).status, 200);
});

test('approve/reject when not SUBMITTED -> 409 (approved, rejected); someone else\'s DRAFT -> 404', async () => {
  const id = await draft('creator1');
  assert.equal((await approve('approver1', id)).status, 404); // a draft is invisible to approvers
  assert.equal((await approve('lead1', id)).status, 404);
  await submit('creator1', id);
  assert.equal((await approve('approver1', id)).status, 200);
  assert.equal((await approve('approver1', id)).status, 409); // second approve
  assert.equal((await approve('lead1', id)).status, 409);
  assert.equal((await reject('lead1', id, { reason: 'late' })).status, 409);
  assert.equal(pos.history.filter((h) => h.action === 'APPROVE').length, 1);
});

test('reject needs a non-empty reason (400) and records it', async () => {
  const id = await draft('creator1');
  await submit('creator1', id);
  for (const body of [{}, { reason: '' }, { reason: '   ' }, { reason: 42 }, { remark: 'wrong key' }]) {
    const r = await reject('approver1', id, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.field, 'reason');
  }
  assert.equal((await reject('approver1', id, { reason: 'x'.repeat(1001) })).status, 400);
  assert.equal(pos.rows.get(id).status, 'SUBMITTED');

  const res = await reject('approver1', id, { reason: '  Unit price for MC-001 should be ₹115  ' });
  assert.equal(res.status, 200);
  assert.equal(res.body.po.status, 'REJECTED');
  assert.equal(res.body.po.rejection.reason, 'Unit price for MC-001 should be ₹115');
  assert.equal(res.body.po.rejection.by.username, 'approver1');
});

test('full cycle: reject -> creator edits the SAME PO -> RESUBMIT -> approve; APPROVED is final', async () => {
  const id = await draft('creator1');
  await submit('creator1', id);
  await reject('approver1', id, { reason: 'Wrong vendor name' });

  const edit = await request(app).put(`/api/pos/${id}`).set('Cookie', as('creator1'))
    .field('data', JSON.stringify(good('PO-1', { vendor_name: 'ABC Industries Pvt Ltd' })));
  assert.equal(edit.status, 200);
  assert.equal(edit.body.po.status, 'REJECTED'); // still rejected until resubmitted

  const re = await submit('creator1', id, { remark: 'Vendor name fixed' });
  assert.equal(re.status, 200);
  assert.equal(re.body.po.history.at(-1).action, 'RESUBMIT');
  assert.equal(re.body.po.rejection, null);

  assert.equal((await approve('approver1', id)).status, 200);
  const final = (await view('creator1', id)).body.po;
  assert.deepEqual(final.history.map((h) => h.action), ['SUBMIT', 'REJECT', 'RESUBMIT', 'APPROVE']);
  assert.deepEqual(final.permissions, { can_edit: false, can_submit: false, can_decide: false });

  // APPROVED cannot be edited, rejected or submitted again.
  const put = await request(app).put(`/api/pos/${id}`).set('Cookie', as('creator1')).field('data', JSON.stringify(good()));
  assert.equal(put.status, 409);
  assert.equal((await submit('creator1', id)).status, 409);
  assert.equal((await reject('approver1', id, { reason: 'changed my mind' })).status, 409);
});

test('SUBMITTED is locked: no edit, no PDF replace, not even by the creator', async () => {
  const id = await draft('creator1');
  await submit('creator1', id);
  const res = await request(app).put(`/api/pos/${id}`).set('Cookie', as('creator1'))
    .field('data', JSON.stringify(good())).attach('pdf', PDF, 'new.pdf');
  assert.equal(res.status, 409);
  assert.equal(storage.files.size, 1);
});

test('two approvals at the same time: exactly one succeeds, one APPROVE entry', async () => {
  const id = await draft('creator1');
  await submit('creator1', id);
  const results = await Promise.all([approve('approver1', id), approve('lead1', id), reject('approver1', id, { reason: 'r' })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal(pos.history.filter((h) => ['APPROVE', 'REJECT'].includes(h.action)).length, 1);
});

test('history has no edit or delete API', async () => {
  const id = await draft('creator1');
  await submit('creator1', id);
  for (const method of ['put', 'patch', 'delete']) {
    const res = await request(app)[method](`/api/pos/${id}/history/1`).set('Cookie', as('creator1'));
    assert.equal(res.status, 404, method);
  }
  assert.equal((await request(app).delete(`/api/pos/${id}`).set('Cookie', as('creator1'))).status, 404);
});
