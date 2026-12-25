// Simultaneous requests against real Postgres connections (pool of 10).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './harness.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); });

const ROUNDS = 15;

test(`two approvers approving at the same moment, ${ROUNDS} rounds: always exactly one winner`, async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const id = await t.poInState(i % 2 ? 'creator1' : 'creator2', 'SUBMITTED');
    const res = await Promise.all([t.approve('approver1', id), t.approve('lead1', id)]);
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 409], `round ${i}`);
    const s = await t.dbState(id);
    assert.equal(s.status, 'APPROVED');
    assert.equal(s.history.filter((h) => h.action === 'APPROVE').length, 1, `round ${i}`);
    const winner = res.find((r) => r.status === 200).body.po.history.at(-1).by.username;
    assert.equal(s.history.at(-1).actor_id, t.ids[winner], 'history names the winner');
  }
});

test(`approve vs reject racing (${ROUNDS} rounds): one decision, status matches history`, async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const id = await t.poInState('creator1', 'SUBMITTED');
    const res = await Promise.all([
      t.approve('approver1', id), t.reject('lead1', id, { reason: 'race' }),
      t.approve('lead1', id), t.reject('approver1', id, { reason: 'race 2' }),
    ]);
    assert.equal(res.filter((r) => r.status === 200).length, 1, `round ${i}: ${res.map((r) => r.status)}`);
    assert.equal(res.filter((r) => r.status === 409).length, 3);
    const s = await t.dbState(id);
    const decisions = s.history.filter((h) => ['APPROVE', 'REJECT'].includes(h.action));
    assert.equal(decisions.length, 1);
    assert.equal(s.status, decisions[0].to_status);
  }
});

test(`double-click on Submit (${ROUNDS} rounds): one SUBMIT entry`, async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const id = await t.poInState('creator2', 'DRAFT');
    const res = await Promise.all([t.submit('creator2', id), t.submit('creator2', id), t.submit('creator2', id)]);
    assert.equal(res.filter((r) => r.status === 200).length, 1, `round ${i}: ${res.map((r) => r.status)}`);
    const s = await t.dbState(id);
    assert.deepEqual(s.history.map((h) => h.action), ['SUBMIT']);
  }
});

test('edit racing with submit: never an edit applied to a SUBMITTED PO', async () => {
  for (let i = 0; i < ROUNDS; i++) {
    const id = await t.poInState('creator1', 'DRAFT');
    const num = (await t.dbState(id)).po_number;
    const body = { po_number: num, po_date: '2026-11-15', vendor_name: `Edited ${i}`, total: '1,24,500', line_items: (await t.view('creator1', id)).body.po.line_items.map((l) => ({ ...l, unit_price: l.unit_price_paise / 100, line_total: l.line_total_paise / 100 })) };
    const [e, s] = await Promise.all([t.edit('creator1', id, body), t.submit('creator1', id)]);
    assert.equal(s.status, 200);
    assert.ok([200, 409].includes(e.status), `edit got ${e.status}`);
    const st = await t.dbState(id);
    assert.equal(st.status, 'SUBMITTED');
    // If the edit "won", it happened BEFORE the submit (and the submit validated it).
    if (e.status === 409) assert.equal(st.vendor_name, 'ABC Industries');
  }
});

test('simultaneous creates with the same PO number: exactly one is saved, losers\' PDFs removed', async () => {
  for (let i = 0; i < 5; i++) {
    const num = `PO-RACE-${i}`;
    const files = t.fakeStorage.files.size;
    const res = await Promise.all(['creator1', 'creator2', 'lead1'].map((u) => t.createDraft(u, { po_number: num })));
    assert.deepEqual(res.map((r) => r.status).sort(), [201, 409, 409]);
    assert.equal(t.fakeStorage.files.size, files + 1);
  }
});
