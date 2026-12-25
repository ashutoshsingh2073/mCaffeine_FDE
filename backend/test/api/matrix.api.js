// The full permission matrix:
//   actors:  creator1, creator2, approver1, lead1, and anonymous
//   owners:  creator1, creator2, lead1 (approver1 can't create POs)
//   states:  DRAFT, SUBMITTED, APPROVED, REJECTED
//   actions: view, open PDF, edit, submit, approve, reject
// For every combination the expected status code comes from the rules in the
// brief (written out below, independently of the app's policy code). Allowed
// actions run on a fresh PO; refused ones must leave the PO and its history
// exactly as they were.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setup, validPo, USERS } from './harness.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); });

const ACTORS = ['creator1', 'creator2', 'approver1', 'lead1', null];
const OWNERS = ['creator1', 'creator2', 'lead1'];
const STATES = ['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED'];
const ACTIONS = ['view', 'pdf', 'edit', 'submit', 'approve', 'reject'];

// The rules, as stated in the brief.
function expected(actor, owner, state, action) {
  if (!actor) return 401;
  const me = USERS[actor];
  const own = actor === owner;
  const canSee = own || (me.isApprover && state !== 'DRAFT'); // approvers never see drafts
  switch (action) {
    case 'view': return canSee ? 200 : 404;
    case 'pdf': return canSee ? 302 : 404;
    case 'edit':
    case 'submit':
      if (!me.isCreator) return 403;               // role checked first
      if (!canSee) return 404;                      // someone else's PO: don't reveal it
      if (!own) return 403;                         // visible (approver) but not theirs
      return ['DRAFT', 'REJECTED'].includes(state) ? 200 : 409;
    case 'approve':
    case 'reject':
      if (!me.isApprover) return 403;               // creators can't decide
      if (!canSee) return 404;                      // someone else's draft
      if (own) return 403;                          // never your own PO
      return state === 'SUBMITTED' ? 200 : 409;     // only SUBMITTED can be decided
    default: throw new Error(action);
  }
}

// After a successful action, the state it must lead to.
const NEXT = {
  submit: { DRAFT: 'SUBMITTED', REJECTED: 'SUBMITTED' },
  approve: { SUBMITTED: 'APPROVED' },
  reject: { SUBMITTED: 'REJECTED' },
};
const HISTORY_ACTION = { submit: { DRAFT: 'SUBMIT', REJECTED: 'RESUBMIT' }, approve: { SUBMITTED: 'APPROVE' }, reject: { SUBMITTED: 'REJECT' } };

async function run(action, actor, id, poNumber) {
  switch (action) {
    case 'view': return t.view(actor, id);
    case 'pdf': return t.req('get', `/api/pos/${id}/pdf`, actor);
    case 'edit': return t.edit(actor, id, validPo({ po_number: poNumber, vendor_name: 'Edited Vendor' }));
    case 'submit': return t.submit(actor, id, { remark: `by ${actor}` });
    case 'approve': return t.approve(actor, id, { remark: `by ${actor}` });
    case 'reject': return t.reject(actor, id, { reason: `by ${actor}` });
    default: throw new Error(action);
  }
}

const shared = new Map(); // `${owner}:${state}` -> id, for refused (non-mutating) cases
async function sharedPo(owner, state) {
  const key = `${owner}:${state}`;
  if (!shared.has(key)) shared.set(key, await t.poInState(owner, state));
  return shared.get(key);
}

let cases = 0;
for (const owner of OWNERS) {
  for (const state of STATES) {
    test(`matrix: PO owned by ${owner} in ${state}`, async () => {
      for (const action of ACTIONS) {
        for (const actor of ACTORS) {
          const want = expected(actor, owner, state, action);
          const label = `${actor ?? 'anonymous'} ${action} ${owner}'s ${state} PO`;
          const mutating = ['edit', 'submit', 'approve', 'reject'].includes(action) && want === 200;
          const id = mutating ? await t.poInState(owner, state) : await sharedPo(owner, state);
          const before = await t.dbState(id);

          const res = await run(action, actor, id, before.po_number);
          assert.equal(res.status, want, `${label}: expected ${want}, got ${res.status} ${res.text?.slice(0, 120)}`);
          cases++;

          const after = await t.dbState(id);
          if (!mutating) {
            // Refused or read-only: nothing changed.
            assert.equal(after.status, before.status, `${label}: status changed`);
            assert.equal(after.history.length, before.history.length, `${label}: history changed`);
            assert.equal(after.vendor_name, before.vendor_name, `${label}: contents changed`);
            if (want >= 400) assert.ok(typeof res.body.error === 'string' && !/stack|at \w+ \(/i.test(res.text), `${label}: unfriendly error`);
          } else if (action === 'edit') {
            assert.equal(after.status, state, `${label}: edit must not change status`);
            assert.equal(after.vendor_name, 'Edited Vendor');
            assert.equal(after.history.length, before.history.length, `${label}: edits are not workflow actions`);
          } else {
            assert.equal(after.status, NEXT[action][state], `${label}: wrong new status`);
            assert.equal(after.history.length, before.history.length + 1, `${label}: exactly one history entry`);
            const h = after.history.at(-1);
            assert.equal(h.action, HISTORY_ACTION[action][state]);
            assert.equal(h.from_status, state);
            assert.equal(h.to_status, NEXT[action][state]);
            assert.equal(h.actor_id, t.ids[actor]);
            assert.equal(h.remark, `by ${actor}`);
          }
        }
      }
    });
  }
}

test('matrix covered every combination', () => {
  assert.equal(cases, OWNERS.length * STATES.length * ACTIONS.length * ACTORS.length); // 360
});

test('approvals queue: only approvers, only SUBMITTED, never their own, oldest first', async () => {
  for (const who of ['creator1', 'creator2']) assert.equal((await t.req('get', '/api/approvals', who)).status, 403);
  assert.equal((await t.req('get', '/api/approvals', null)).status, 401);
  for (const who of ['approver1', 'lead1']) {
    const q = (await t.req('get', '/api/approvals', who)).body.pos;
    const rows = (await t.pool.query('SELECT id, status, created_by, submitted_at FROM purchase_orders WHERE id = ANY($1)', [q.map((p) => p.id)])).rows;
    assert.ok(rows.every((r) => r.status === 'SUBMITTED'), who);
    assert.ok(rows.every((r) => r.created_by !== t.ids[who]), `${who} sees own PO in queue`);
    const times = q.map((p) => new Date(p.submitted_at).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => a - b), `${who}: oldest first`);
    const expectedCount = (await t.pool.query("SELECT count(*) AS n FROM purchase_orders WHERE status = 'SUBMITTED' AND created_by <> $1", [t.ids[who]])).rows[0].n;
    assert.equal(q.length, expectedCount, who);
  }
});

test('"my POs" list: each creator sees exactly their own POs, any status', async () => {
  for (const who of ['creator1', 'creator2', 'lead1']) {
    const list = (await t.req('get', '/api/pos', who)).body.pos;
    const mine = (await t.pool.query('SELECT count(*) AS n FROM purchase_orders WHERE created_by = $1', [t.ids[who]])).rows[0].n;
    assert.equal(list.length, mine, who);
    const owners = (await t.pool.query('SELECT DISTINCT created_by FROM purchase_orders WHERE id = ANY($1)', [list.map((p) => p.id)])).rows;
    assert.deepEqual(owners.map((o) => o.created_by), [t.ids[who]], who);
  }
});
