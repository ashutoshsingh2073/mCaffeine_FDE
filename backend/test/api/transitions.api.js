// Every status transition (allowed and not), the history trail, its
// append-only guarantee, and that status + history commit atomically.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, validPo } from './harness.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); });

const STATES = ['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED'];
const ALLOWED = new Set(['DRAFT>SUBMITTED', 'SUBMITTED>APPROVED', 'SUBMITTED>REJECTED', 'REJECTED>SUBMITTED']);

test('API: every allowed transition works and records who, what, when and the remark', async () => {
  const id = await t.poInState('creator1', 'DRAFT');
  const steps = [
    ['submit', 'creator1', { remark: 'first submit' }, 'SUBMITTED', 'SUBMIT'],
    ['reject', 'approver1', { reason: 'MC-001 rate is wrong' }, 'REJECTED', 'REJECT'],
    ['submit', 'creator1', { remark: 'rate fixed' }, 'SUBMITTED', 'RESUBMIT'],
    ['reject', 'lead1', { reason: 'vendor address missing' }, 'REJECTED', 'REJECT'],
    ['submit', 'creator1', {}, 'SUBMITTED', 'RESUBMIT'],
    ['approve', 'lead1', { remark: 'ok' }, 'APPROVED', 'APPROVE'],
  ];
  for (const [action, who, body, to, historyAction] of steps) {
    const before = Date.now();
    const r = await t[action](who, id, body);
    assert.equal(r.status, 200, `${action} by ${who}: ${r.text}`);
    assert.equal(r.body.po.status, to);
    const h = r.body.po.history.at(-1);
    assert.equal(h.action, historyAction);
    assert.equal(h.to_status, to);
    assert.equal(h.by.username, who);
    assert.equal(h.remark, body.remark ?? body.reason ?? null);
    assert.ok(Math.abs(new Date(h.at).getTime() - before) < 10_000, 'server timestamp');
  }
  const s = await t.dbState(id);
  assert.deepEqual(s.history.map((h) => h.action), ['SUBMIT', 'REJECT', 'RESUBMIT', 'REJECT', 'RESUBMIT', 'APPROVE']);
  assert.ok(s.history.every((h, i) => i === 0 || h.created_at >= s.history[i - 1].created_at));
});

test('API: every disallowed transition is refused with 409 and changes nothing', async () => {
  // (actor is always someone who WOULD be allowed if the status were right)
  const cases = [
    ['DRAFT', 'approve', 'approver1'], ['DRAFT', 'reject', 'approver1'],             // approver1 can't even see it -> 404 (checked in matrix)
    ['SUBMITTED', 'submit', 'creator1'],
    ['APPROVED', 'submit', 'creator1'], ['APPROVED', 'approve', 'approver1'], ['APPROVED', 'reject', 'approver1'],
    ['REJECTED', 'approve', 'approver1'], ['REJECTED', 'reject', 'approver1'],
  ];
  for (const [state, action, who] of cases) {
    const id = await t.poInState('creator1', state);
    const before = await t.dbState(id);
    const r = await t[action](who, id);
    const want = state === 'DRAFT' ? 404 : 409;
    assert.equal(r.status, want, `${action} on ${state}: ${r.text}`);
    const after = await t.dbState(id);
    assert.equal(after.status, state);
    assert.equal(after.history.length, before.history.length);
  }
  // Edit is the other locked action.
  for (const state of ['SUBMITTED', 'APPROVED']) {
    const id = await t.poInState('creator1', state);
    const num = (await t.dbState(id)).po_number;
    assert.equal((await t.edit('creator1', id, validPo({ po_number: num }))).status, 409, state);
  }
});

test('DB: all 12 status changes, only the 4 allowed ones are accepted by the database itself', async () => {
  const results = [];
  for (const from of STATES) {
    for (const to of STATES) {
      if (from === to) continue;
      const id = await t.poInState('creator2', from);
      const err = await t.pool.query('UPDATE purchase_orders SET status = $1 WHERE id = $2', [to, id]).then(() => null, (e) => e);
      const allowed = ALLOWED.has(`${from}>${to}`);
      results.push(`${from}>${to}:${err ? 'refused' : 'accepted'}`);
      assert.equal(!err, allowed, `${from} -> ${to} should be ${allowed ? 'accepted' : 'refused'} (${err?.message})`);
    }
  }
  assert.equal(results.length, 12);
});

test('DB: APPROVED is final, SUBMITTED contents/PDF/lines are locked, creator cannot change', async () => {
  const approved = await t.poInState('creator1', 'APPROVED');
  const submitted = await t.poInState('creator1', 'SUBMITTED');
  const draft = await t.poInState('creator1', 'DRAFT');
  const refuse = async (sql, params, pattern) => {
    const e = await t.pool.query(sql, params).then(() => null, (x) => x);
    assert.ok(e, `should be refused: ${sql}`);
    assert.match(e.message, pattern);
  };
  await refuse('UPDATE purchase_orders SET vendor_name = $2 WHERE id = $1', [approved, 'x'], /approved and final/);
  await refuse('UPDATE purchase_orders SET total_paise = 1 WHERE id = $1', [submitted], /locked/);
  await refuse("UPDATE purchase_orders SET pdf_path = 'pos/other.pdf' WHERE id = $1", [submitted], /locked/);
  await refuse('UPDATE po_line_items SET quantity = 1 WHERE po_id = $1', [submitted], /locked/);
  await refuse('DELETE FROM po_line_items WHERE po_id = $1', [approved], /locked/);
  await refuse('UPDATE purchase_orders SET created_by = $2 WHERE id = $1', [draft, t.ids.creator2], /creator cannot change/);
  // Drafts are editable at the DB level.
  await t.pool.query('UPDATE purchase_orders SET vendor_name = $2 WHERE id = $1', [draft, 'fine']);
});

test('history is append-only: UPDATE, DELETE and TRUNCATE are refused by the database', async () => {
  const id = await t.poInState('creator1', 'APPROVED');
  for (const sql of [
    ["UPDATE po_history SET remark = 'tampered' WHERE po_id = $1", [id]],
    ["UPDATE po_history SET actor_id = $2 WHERE po_id = $1", [id, t.ids.lead1]],
    ['DELETE FROM po_history WHERE po_id = $1', [id]],
    ['TRUNCATE po_history', []],
  ]) {
    const e = await t.pool.query(...sql).then(() => null, (x) => x);
    assert.match(e?.message ?? '', /append-only/, sql[0]);
  }
  assert.equal((await t.dbState(id)).history.length, 2);
  // ...and the API has no route that edits or deletes history or POs.
  for (const [m, p] of [['put', `/api/pos/${id}/history/1`], ['delete', `/api/pos/${id}/history/1`], ['patch', `/api/pos/${id}`], ['delete', `/api/pos/${id}`]]) {
    assert.equal((await t.req(m, p, 'creator1')).status, 404, `${m} ${p}`);
  }
});

test('history rows must match a real transition, and a REJECT needs a reason (DB constraints)', async () => {
  const id = await t.poInState('creator1', 'SUBMITTED');
  const ins = (action, from, to, remark) => t.pool.query(
    'INSERT INTO po_history (po_id, action, from_status, to_status, actor_id, remark) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, action, from, to, t.ids.approver1, remark],
  ).then(() => null, (e) => e);
  assert.match((await ins('REJECT', 'SUBMITTED', 'REJECTED', '   '))?.message, /reject_needs_reason/);
  assert.match((await ins('REJECT', 'SUBMITTED', 'REJECTED', null))?.message, /reject_needs_reason/);
  assert.match((await ins('APPROVE', 'DRAFT', 'APPROVED', null))?.message, /action_matches/);
  assert.match((await ins('SUBMIT', 'APPROVED', 'SUBMITTED', null))?.message, /action_matches/);
});

test('status change and history entry are one transaction: if history fails, the status stays', async () => {
  // Only possible on a throwaway database: make history inserts fail on demand.
  await t.pool.query(`
    CREATE FUNCTION test_fail_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.remark = 'FAIL-HISTORY' THEN RAISE EXCEPTION 'simulated history failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER test_fail_history BEFORE INSERT ON po_history FOR EACH ROW EXECUTE FUNCTION test_fail_history();
  `);
  try {
    const draft = await t.poInState('creator1', 'DRAFT');
    let r = await t.submit('creator1', draft, { remark: 'FAIL-HISTORY' });
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { error: 'Something went wrong. Please try again.' }); // no internals leaked
    assert.equal((await t.dbState(draft)).status, 'DRAFT');
    assert.equal((await t.dbState(draft)).history.length, 0);

    const sub = await t.poInState('creator1', 'SUBMITTED');
    r = await t.approve('approver1', sub, { remark: 'FAIL-HISTORY' });
    assert.equal(r.status, 500);
    let s = await t.dbState(sub);
    assert.equal(s.status, 'SUBMITTED');
    assert.equal(s.history.length, 1);

    r = await t.reject('approver1', sub, { reason: 'FAIL-HISTORY' });
    assert.equal(r.status, 500);
    s = await t.dbState(sub);
    assert.equal(s.status, 'SUBMITTED');

    // And it still works normally afterwards.
    assert.equal((await t.approve('approver1', sub, { remark: 'fine' })).status, 200);
  } finally {
    await t.pool.query('DROP TRIGGER test_fail_history ON po_history; DROP FUNCTION test_fail_history();');
  }
});

test('rejected PO: the creator fixes the SAME PO (no new upload needed) and resubmits', async () => {
  const id = await t.poInState('creator1', 'REJECTED');
  const before = await t.dbState(id);
  const edit = await t.edit('creator1', id, validPo({ po_number: before.po_number, vendor_name: 'ABC Industries Pvt Ltd' }));
  assert.equal(edit.status, 200);
  assert.equal(edit.body.po.status, 'REJECTED');
  assert.equal(edit.body.po.rejection.reason, 'Rate looks wrong');
  const re = await t.submit('creator1', id, { remark: 'vendor fixed' });
  assert.equal(re.status, 200);
  assert.equal(re.body.po.id, id);
  assert.equal(re.body.po.rejection, null);
  const after = await t.dbState(id);
  assert.equal(after.pdf_path, before.pdf_path);
  assert.deepEqual(after.history.map((h) => h.action), ['SUBMIT', 'REJECT', 'RESUBMIT']);
  assert.equal((await t.pool.query('SELECT count(*) AS n FROM purchase_orders WHERE po_number = $1', [before.po_number])).rows[0].n, 1);
});
