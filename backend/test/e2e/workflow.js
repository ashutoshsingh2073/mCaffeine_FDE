// End-to-end checks of the approval workflow against a RUNNING server and the
// real Supabase database (including real concurrent requests and the
// database's own triggers). Cleans up everything it creates.
//   BASE_URL=http://localhost:4000 node test/e2e/workflow.js
import '../../src/lib/env.js';
import { getPool } from '../../src/lib/db.js';
import { createStorage } from '../../src/lib/storage.js';

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const PW = (u) => process.env[`SEED_PASSWORD_${u.toUpperCase()}`];
const RUN = `WF-${Date.now().toString(36).toUpperCase()}`;
const results = [];
const check = (name, ok, detail = '') => results.push({ ok, name, detail });
const pool = getPool();

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const good = (num, over = {}) => ({
  po_number: num, po_date: '2026-11-15', vendor_name: 'ABC Industries', total: '₹1,24,500.00',
  line_items: [
    { sku: 'MC-001', description: 'Body Wash 200ml', quantity: '500', unit_price: '120', line_total: '60,000' },
    { sku: 'MC-014', description: 'Coffee Face Scrub 100g', quantity: '300', unit_price: '95', line_total: '28,500' },
    { sku: 'HY-203', description: 'Sunscreen SPF50 50ml', quantity: '200', unit_price: '180', line_total: '36,000' },
  ],
  ...over,
});

async function login(u) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${10 + Math.floor(Math.random() * 200)}` },
    body: JSON.stringify({ username: u, password: PW(u) }),
  });
  if (res.status !== 200) throw new Error(`login ${u}: ${res.status}`);
  return res.headers.get('set-cookie').split(';')[0];
}
async function call(method, path, cookie, body) {
  const isForm = body instanceof FormData;
  const res = await fetch(BASE + path, {
    method, redirect: 'manual',
    headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text };
}
async function createDraft(cookie, data) {
  const f = new FormData();
  f.append('data', JSON.stringify(data));
  f.append('pdf', new Blob([PDF], { type: 'application/pdf' }), 'po.pdf');
  const r = await call('POST', '/api/pos', cookie, f);
  if (r.status !== 201) throw new Error(`create failed ${r.status} ${r.text}`);
  return r.json.po.id;
}
const historyRows = async (id) => (await pool.query('SELECT action, from_status, to_status, remark, created_at, actor_id FROM po_history WHERE po_id = $1 ORDER BY id', [id])).rows;
const statusOf = async (id) => (await pool.query('SELECT status FROM purchase_orders WHERE id = $1', [id])).rows[0].status;

const c1 = await login('creator1'), c2 = await login('creator2'), ap = await login('approver1'), ld = await login('lead1');
const ids = (await pool.query("SELECT id, username FROM users")).rows.reduce((m, r) => ({ ...m, [r.username]: r.id }), {});

try {
  // ---- submit with server-side checks ----
  const bad = await createDraft(c1, good(`${RUN}-BAD`, { total: '₹1,42,500.00' }));
  let r = await call('POST', `/api/pos/${bad}/submit`, c1, { total: '1,24,500' });
  check('submit of an invalid PO -> 422 with the issues, status unchanged, no history',
    r.status === 422 && r.json?.issues?.[0]?.code === 'total_mismatch' && (await statusOf(bad)) === 'DRAFT' && (await historyRows(bad)).length === 0,
    `${r.status} ${r.text.slice(0, 200)}`);

  const p1 = await createDraft(c1, good(`${RUN}-1`));
  check('approver1 cannot see the draft (404)', (await call('GET', `/api/pos/${p1}`, ap)).status === 404);
  check('approver1 approving the draft -> 404 (drafts are invisible)', (await call('POST', `/api/pos/${p1}/approve`, ap)).status === 404);
  check('creator2 submitting creator1 PO -> 404', (await call('POST', `/api/pos/${p1}/submit`, c2)).status === 404);
  check('approver1 submitting -> 403', (await call('POST', `/api/pos/${p1}/submit`, ap)).status === 403);

  // Double-click on submit: two requests at once.
  const subs = await Promise.all([call('POST', `/api/pos/${p1}/submit`, c1, { remark: 'first' }), call('POST', `/api/pos/${p1}/submit`, c1, { remark: 'second' })]);
  const h1 = await historyRows(p1);
  check('two simultaneous submits: one 200, one 409, exactly one SUBMIT entry',
    subs.map((s) => s.status).sort().join() === '200,409' && h1.length === 1 && h1[0].action === 'SUBMIT',
    `${subs.map((s) => s.status)} history=${h1.length}`);
  check('  history: who, what, server time, remark', h1[0].actor_id === ids.creator1 && h1[0].from_status === 'DRAFT'
    && h1[0].to_status === 'SUBMITTED' && h1[0].created_at instanceof Date && ['first', 'second'].includes(h1[0].remark));

  // ---- locked once submitted ----
  const f = new FormData(); f.append('data', JSON.stringify(good(`${RUN}-1`, { vendor_name: 'Changed' }))); f.append('pdf', new Blob([PDF]), 'x.pdf');
  check('submitted PO: edit/replace PDF -> 409', (await call('PUT', `/api/pos/${p1}`, c1, f)).status === 409);
  check('creator1 cannot approve (403)', (await call('POST', `/api/pos/${p1}/approve`, c1)).status === 403);
  check('creator2 cannot approve (403)', (await call('POST', `/api/pos/${p1}/approve`, c2)).status === 403);

  // ---- queue ----
  const q = await call('GET', '/api/approvals', ap);
  check('approver1 queue contains the submitted PO, not drafts', q.json.pos.some((p) => p.id === p1) && !q.json.pos.some((p) => p.id === bad));
  check('creator1 cannot read the queue (403)', (await call('GET', '/api/approvals', c1)).status === 403);

  // ---- concurrent approvals: the real conditional UPDATE ----
  const race = await Promise.all([
    call('POST', `/api/pos/${p1}/approve`, ap, { remark: 'approver1' }),
    call('POST', `/api/pos/${p1}/approve`, ld, { remark: 'lead1' }),
    call('POST', `/api/pos/${p1}/reject`, ap, { reason: 'reject racer' }),
    call('POST', `/api/pos/${p1}/approve`, ap, { remark: 'approver1 again' }),
  ]);
  const decisions = (await historyRows(p1)).filter((h) => ['APPROVE', 'REJECT'].includes(h.action));
  check('4 simultaneous approve/reject calls: exactly one 200, three 409, one decision in history',
    race.filter((x) => x.status === 200).length === 1 && race.filter((x) => x.status === 409).length === 3 && decisions.length === 1,
    `${race.map((x) => x.status)} decisions=${decisions.length}`);
  check('  final status matches the single winning decision', (await statusOf(p1)) === decisions[0].to_status);

  // ---- lead1 own PO ----
  const own = await createDraft(ld, good(`${RUN}-LEAD`));
  check('lead1 submits own PO', (await call('POST', `/api/pos/${own}/submit`, ld)).status === 200);
  r = await call('POST', `/api/pos/${own}/approve`, ld);
  check('lead1 approving own PO -> 403', r.status === 403, `${r.status} ${r.text}`);
  check('lead1 rejecting own PO -> 403', (await call('POST', `/api/pos/${own}/reject`, ld, { reason: 'x' })).status === 403);
  check('lead1 own PO not in lead1 queue, but in approver1 queue',
    !(await call('GET', '/api/approvals', ld)).json.pos.some((p) => p.id === own) && (await call('GET', '/api/approvals', ap)).json.pos.some((p) => p.id === own));

  // ---- reject -> fix -> resubmit -> approve ----
  r = await call('POST', `/api/pos/${own}/reject`, ap, { reason: '   ' });
  check('reject with blank reason -> 400', r.status === 400 && r.json?.field === 'reason');
  r = await call('POST', `/api/pos/${own}/reject`, ap, { reason: 'Wrong vendor address' });
  check('approver1 rejects with a reason -> REJECTED', r.status === 200 && r.json.po.status === 'REJECTED' && r.json.po.rejection.reason === 'Wrong vendor address');
  check('approve after reject -> 409', (await call('POST', `/api/pos/${own}/approve`, ap)).status === 409);
  const f2 = new FormData(); f2.append('data', JSON.stringify(good(`${RUN}-LEAD`, { vendor_name: 'ABC Industries Pvt Ltd' })));
  check('creator edits the same rejected PO', (await call('PUT', `/api/pos/${own}`, ld, f2)).status === 200);
  check('resubmit -> SUBMITTED', (await call('POST', `/api/pos/${own}/submit`, ld, { remark: 'fixed' })).json?.po?.status === 'SUBMITTED');
  r = await call('POST', `/api/pos/${own}/approve`, ap);
  check('approver1 approves', r.status === 200 && r.json.po.status === 'APPROVED');
  const hl = await historyRows(own);
  check('history: SUBMIT, REJECT, RESUBMIT, APPROVE', hl.map((h) => h.action).join() === 'SUBMIT,REJECT,RESUBMIT,APPROVE', hl.map((h) => h.action).join());
  check('  timestamps are in order', hl.every((h, i) => i === 0 || h.created_at >= hl[i - 1].created_at));
  check('APPROVED: resubmit -> 409', (await call('POST', `/api/pos/${own}/submit`, ld)).status === 409);
  check('APPROVED: reject -> 409', (await call('POST', `/api/pos/${own}/reject`, ap, { reason: 'x' })).status === 409);

  // ---- the database's own protections ----
  const tryDb = async (sql, params) => pool.query(sql, params).then(() => null, (e) => e);
  let e = await tryDb('UPDATE po_history SET remark = $1 WHERE po_id = $2', ['tampered', own]);
  check('DB: UPDATE on history is refused', e?.message?.includes('append-only'), e?.message);
  e = await tryDb('DELETE FROM po_history WHERE po_id = $1', [own]);
  check('DB: DELETE on history is refused', e?.message?.includes('append-only'), e?.message);
  e = await tryDb('TRUNCATE po_history');
  check('DB: TRUNCATE on history is refused', e?.message?.includes('append-only'), e?.message);
  e = await tryDb("UPDATE purchase_orders SET status = 'DRAFT' WHERE id = $1", [own]);
  check('DB: an APPROVED PO cannot change at all', e?.message?.includes('approved and final'), e?.message);
  const sub = await createDraft(c2, good(`${RUN}-DB`));
  await call('POST', `/api/pos/${sub}/submit`, c2);
  e = await tryDb("UPDATE purchase_orders SET total_paise = 1 WHERE id = $1", [sub]);
  check('DB: a SUBMITTED PO\'s contents are locked', e?.message?.includes('locked'), e?.message);
  e = await tryDb("UPDATE purchase_orders SET pdf_path = 'pos/other.pdf' WHERE id = $1", [sub]);
  check('DB: a SUBMITTED PO\'s PDF is locked', e?.message?.includes('locked'), e?.message);
  e = await tryDb("UPDATE po_line_items SET quantity = 1 WHERE po_id = $1", [sub]);
  check('DB: line items of a SUBMITTED PO are locked', e?.message?.includes('locked'), e?.message);
  e = await tryDb("UPDATE purchase_orders SET status = 'DRAFT' WHERE id = $1", [sub]);
  check('DB: SUBMITTED -> DRAFT is not an allowed status change', e?.message?.includes('not allowed'), e?.message);
  e = await tryDb("INSERT INTO po_history (po_id, action, from_status, to_status, actor_id, remark) VALUES ($1, 'REJECT', 'SUBMITTED', 'REJECTED', $2, '  ')", [sub, ids.approver1]);
  check('DB: a REJECT entry without a reason is refused', e?.message?.includes('po_history_reject_needs_reason'), e?.message);
  e = await tryDb("INSERT INTO po_history (po_id, action, from_status, to_status, actor_id) VALUES ($1, 'APPROVE', 'DRAFT', 'APPROVED', $2)", [sub, ids.approver1]);
  check('DB: a history entry that does not match a real transition is refused', e?.message?.includes('po_history_action_matches'), e?.message);
  const rls = (await pool.query("SELECT relrowsecurity FROM pg_class WHERE relname = 'po_history' AND relnamespace = 'public'::regnamespace")).rows[0];
  check('RLS is on for po_history', rls.relrowsecurity === true);
} finally {
  // Clean-up. History is append-only, so the test switches the guard trigger
  // off for its own rows only, inside one transaction, then back on.
  const client = await pool.connect();
  const storage = createStorage();
  try {
    const { rows } = await client.query('SELECT id, pdf_path FROM purchase_orders WHERE po_number LIKE $1', [`${RUN}%`]);
    await client.query('BEGIN');
    await client.query('ALTER TABLE po_history DISABLE TRIGGER po_history_no_update_delete');
    await client.query('DELETE FROM po_history WHERE po_id = ANY($1)', [rows.map((r) => r.id)]);
    await client.query('ALTER TABLE po_history ENABLE TRIGGER po_history_no_update_delete');
    await client.query('DELETE FROM purchase_orders WHERE po_number LIKE $1', [`${RUN}%`]);
    await client.query('COMMIT');
    for (const row of rows) await storage.remove(row.pdf_path).catch(() => {});
    const trig = (await client.query("SELECT tgenabled FROM pg_trigger WHERE tgname = 'po_history_no_update_delete'")).rows[0];
    check('clean-up done and the history guard is back ON', trig.tgenabled === 'O');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    check('clean-up', false, err.message);
  } finally {
    client.release();
    await pool.end();
  }
}

const failed = results.filter((x) => !x.ok);
for (const x of results) console.log(`${x.ok ? 'PASS' : 'FAIL'}  ${x.name}${x.ok ? '' : `\n        -> ${x.detail}`}`);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
