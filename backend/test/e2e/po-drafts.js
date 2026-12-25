// End-to-end checks of PO drafts against a RUNNING server, the real Supabase
// database and the real private bucket. Cleans up everything it creates.
//   BASE_URL=http://localhost:4000 node test/e2e/po-drafts.js
import '../../src/lib/env.js';
import { getPool } from '../../src/lib/db.js';
import { createStorage } from '../../src/lib/storage.js';

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const PW = (u) => process.env[`SEED_PASSWORD_${u.toUpperCase()}`];
const RUN = `E2E-${Date.now().toString(36).toUpperCase()}`;
const results = [];
const check = (name, ok, detail = '') => results.push({ ok, name, detail });
const pool = getPool();
const bucket = process.env.SUPABASE_BUCKET || 'po-pdfs';

// A real one-page PDF with a correct xref table.
function makePdf(text) {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = `BT /F1 14 Tf 72 770 Td (${text}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => { const at = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

async function login(u) {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${Math.floor(Math.random() * 250)}` },
    body: JSON.stringify({ username: u, password: PW(u) }),
  });
  if (res.status !== 200) throw new Error(`login ${u} failed: ${res.status}`);
  return res.headers.get('set-cookie').split(';')[0];
}
async function send(method, path, cookie, { data, pdf, name = 'po.pdf' } = {}) {
  const form = new FormData();
  if (data !== undefined) form.append('data', typeof data === 'string' ? data : JSON.stringify(data));
  if (pdf) form.append('pdf', new Blob([pdf], { type: 'application/pdf' }), name);
  const res = await fetch(BASE + path, { method, headers: cookie ? { Cookie: cookie } : {}, body: form, redirect: 'manual' });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text, location: res.headers.get('location') };
}
const get = (path, cookie) => fetch(BASE + path, { headers: cookie ? { Cookie: cookie } : {}, redirect: 'manual' })
  .then(async (r) => ({ status: r.status, location: r.headers.get('location'), json: await r.json().catch(() => null) }));
const objectExists = async (path) => (await pool.query('SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND name = $2', [bucket, path])).rowCount === 1;
const countObjects = async () => (await pool.query('SELECT count(*) AS n FROM storage.objects WHERE bucket_id = $1', [bucket])).rows[0].n;
const pathOf = async (id) => (await pool.query('SELECT pdf_path FROM purchase_orders WHERE id = $1', [id])).rows[0]?.pdf_path;

const sample1 = (num, over = {}) => ({
  po_number: num, po_date: '2026-11-15', vendor_name: 'ABC Industries', total: '₹1,24,500.00',
  line_items: [
    { sku: 'MC-001', description: 'Body Wash 200ml', quantity: '500', unit_price: '₹120.00', line_total: '₹60,000.00' },
    { sku: 'MC-014', description: 'Coffee Face Scrub 100g', quantity: '300', unit_price: '₹95.00', line_total: '₹28,500.00' },
    { sku: 'HY-203', description: 'Sunscreen SPF50 50ml', quantity: '200', unit_price: '₹180.00', line_total: '₹36,000.00' },
  ],
  ...over,
});

const c1 = await login('creator1'), c2 = await login('creator2'), ap = await login('approver1'), ld = await login('lead1');
const created = [];
try {
  // ---- create ----
  let r = await send('POST', '/api/pos', c1, { data: sample1(`${RUN}-001`), pdf: makePdf('PO 1'), name: 'sample_1_digital.pdf' });
  check('creator1 creates a draft -> 201', r.status === 201, `${r.status} ${r.text.slice(0, 200)}`);
  const po1 = r.json?.po; if (po1) created.push(po1.id);
  check('  status DRAFT, extraction manual', po1?.status === 'DRAFT' && po1?.extraction_method === 'manual');
  check('  date round-trips unchanged as 2026-11-15', po1?.po_date === '2026-11-15', po1?.po_date);
  check('  money stored as integer paise', po1?.total_paise === 12450000 && po1?.line_items[0].unit_price_paise === 12000 && po1?.line_items[0].quantity === '500',
    JSON.stringify(po1?.line_items[0]));
  check('  checks pass for sample 1', po1?.checks.ready_to_submit === true);
  const dbRow = (await pool.query("SELECT po_date::text AS d, pg_typeof(total_paise)::text AS t, total_paise FROM purchase_orders WHERE id = $1", [po1.id])).rows[0];
  check('  in the database: date 2026-11-15, total bigint 12450000', dbRow.d === '2026-11-15' && dbRow.t === 'bigint' && dbRow.total_paise === 12450000, JSON.stringify(dbRow));
  const path1 = await pathOf(po1.id);
  check('  PDF stored in the private bucket under a random name', /^pos\/[0-9a-f-]{36}\.pdf$/.test(path1) && await objectExists(path1), path1);

  r = await send('POST', '/api/pos', c1, { data: sample1(`${RUN}-002`, { total: '₹1,42,500.00' }), pdf: makePdf('PO 2') });
  if (r.json?.po) created.push(r.json.po.id);
  check('sample 2 (wrong printed total) saves as draft but is flagged', r.status === 201 && r.json.po.checks.totals_match === false
    && r.json.po.checks.issues.some((i) => i.field === 'total' && i.code === 'total_mismatch'), JSON.stringify(r.json?.po?.checks?.issues));

  // ---- duplicates ----
  let before = await countObjects();
  r = await send('POST', '/api/pos', c2, { data: sample1(`${RUN.toLowerCase()}-001 `), pdf: makePdf('resent') });
  check('sample 3 (resent, other creator, other case) -> 409 exact message', r.status === 409 && r.json?.error === 'This PO number already exists', `${r.status} ${r.text}`);
  check('  409 reveals nothing about the existing PO', !/creator1|ABC|DRAFT|[0-9a-f]{8}-/.test(r.text), r.text);
  check('  the duplicate upload was removed from the bucket', (await countObjects()) === before, `${before} -> ${await countObjects()}`);

  // ---- validation of the upload ----
  r = await send('POST', '/api/pos', c1, { data: sample1(`${RUN}-X1`), pdf: Buffer.from('\x89PNG\r\n\x1a\n' + 'x'.repeat(300)), name: 'fake.pdf' });
  check('PNG renamed to .pdf -> 400', r.status === 400 && r.json?.field === 'pdf', `${r.status} ${r.text}`);
  r = await send('POST', '/api/pos', c1, { data: sample1(`${RUN}-X2`), pdf: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(5 * 1024 * 1024 + 10), Buffer.from('%%EOF')]) });
  check('PDF over 5 MB -> 413', r.status === 413, `${r.status} ${r.text}`);
  r = await send('POST', '/api/pos', c1, { data: sample1(`${RUN}-X3`) });
  check('no PDF -> 400', r.status === 400 && r.json?.field === 'pdf', `${r.status} ${r.text}`);
  r = await send('POST', '/api/pos', c1, { data: sample1(''), pdf: makePdf('x') });
  check('no PO number -> 400', r.status === 400 && r.json?.field === 'po_number', `${r.status} ${r.text}`);
  r = await send('POST', '/api/pos', c1, { data: { po_number: `${RUN}-003`, total: 'not money', line_items: [] }, pdf: makePdf('PO 3') });
  if (r.json?.po) created.push(r.json.po.id);
  check('incomplete draft (only number + PDF) is saved, with issues listed', r.status === 201 && r.json.po.checks.issues.some((i) => i.message === 'Line items not checked'),
    `${r.status} ${JSON.stringify(r.json?.po?.checks?.issues?.map((i) => i.message))}`);

  // ---- permissions ----
  check('anonymous create -> 401', (await send('POST', '/api/pos', null, { data: sample1(`${RUN}-X4`), pdf: makePdf('x') })).status === 401);
  check('approver1 create -> 403', (await send('POST', '/api/pos', ap, { data: sample1(`${RUN}-X5`), pdf: makePdf('x') })).status === 403);
  r = await send('POST', '/api/pos', ld, { data: sample1(`${RUN}-L1`), pdf: makePdf('lead') });
  if (r.json?.po) created.push(r.json.po.id);
  check('lead1 create -> 201', r.status === 201, `${r.status}`);

  const list1 = await get('/api/pos', c1), list2 = await get('/api/pos', c2);
  check('creator1 lists only own POs', list1.json.pos.every((p) => !p.po_number.endsWith('-L1')) && list1.json.pos.some((p) => p.po_number === `${RUN}-001`));
  check('creator2 does not see creator1 POs', !list2.json.pos.some((p) => p.po_number.startsWith(RUN)));
  for (const [who, cookie] of [['creator2', c2], ['approver1', ap], ['lead1', ld]]) {
    check(`${who} opens creator1's draft by id -> 404`, (await get(`/api/pos/${po1.id}`, cookie)).status === 404);
    check(`${who} opens creator1's PDF -> 404`, (await get(`/api/pos/${po1.id}/pdf`, cookie)).status === 404);
  }

  // ---- signed URL ----
  r = await get(`/api/pos/${po1.id}/pdf`, c1);
  check('owner PDF link -> 302 to a signed URL', r.status === 302 && /\/storage\/v1\/object\/sign\//.test(r.location || ''), `${r.status}`);
  const token = new URL(r.location).searchParams.get('token');
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  check('  signed URL expires after 60 seconds', claims.exp - claims.iat === 60, JSON.stringify({ iat: claims.iat, exp: claims.exp }));
  const file = await fetch(r.location);
  const bytes = Buffer.from(await file.arrayBuffer());
  check('  signed URL serves the original PDF', file.status === 200 && bytes.subarray(0, 5).toString() === '%PDF-' && bytes.includes(Buffer.from('PO 1')), `${file.status}`);
  const publicUrl = `${process.env.SUPABASE_URL}/storage/v1/object/public/${bucket}/${path1}`;
  check('  the bucket is private: public URL does not work', (await fetch(publicUrl)).status >= 400);

  // ---- edit ----
  r = await send('PUT', `/api/pos/${po1.id}`, c1, { data: sample1(`${RUN}-001`, { vendor_name: 'ABC Industries Pvt Ltd' }) });
  check('edit with the same PO number -> 200', r.status === 200 && r.json?.po?.vendor_name === 'ABC Industries Pvt Ltd', `${r.status} ${r.text.slice(0, 150)}`);
  r = await send('PUT', `/api/pos/${po1.id}`, c1, { data: sample1(`${RUN}-002`) });
  check("edit to another PO's number -> 409", r.status === 409 && r.json?.error === 'This PO number already exists', `${r.status}`);
  before = await countObjects();
  r = await send('PUT', `/api/pos/${po1.id}`, c1, { data: sample1(`${RUN}-002`), pdf: makePdf('dup edit') });
  check('  ...with a new PDF: the new upload is removed again', r.status === 409 && (await countObjects()) === before && await objectExists(path1));
  r = await send('PUT', `/api/pos/${po1.id}`, c1, { data: sample1(`${RUN}-001`), pdf: makePdf('PO 1 v2'), name: 'signed_copy.pdf' });
  const path1b = await pathOf(po1.id);
  check('replace PDF -> 200, new file stored, old file deleted', r.status === 200 && r.json.po.pdf.filename === 'signed_copy.pdf'
    && path1b !== path1 && await objectExists(path1b) && !(await objectExists(path1)), `${r.status}`);
  r = await send('PUT', `/api/pos/${po1.id}`, c2, { data: sample1(`${RUN}-001`) });
  check('creator2 edits creator1 PO -> 404', r.status === 404, `${r.status}`);

  await pool.query("UPDATE purchase_orders SET status = 'SUBMITTED' WHERE id = $1", [po1.id]);
  r = await send('PUT', `/api/pos/${po1.id}`, c1, { data: sample1(`${RUN}-001`) });
  check('SUBMITTED PO is locked -> 409', r.status === 409, `${r.status} ${r.text}`);
  check('approver1 can view a SUBMITTED PO (read-only)', (await get(`/api/pos/${po1.id}`, ap)).json?.po?.permissions?.can_edit === false);
  r = await send('PUT', `/api/pos/${po1.id}`, ld, { data: sample1(`${RUN}-001`) });
  check('lead1 (approver) cannot edit it -> 403', r.status === 403, `${r.status}`);

  // ---- database-level protections ----
  const dup = await pool.query(`INSERT INTO purchase_orders (po_number, pdf_path, pdf_filename, pdf_size_bytes, created_by)
    SELECT $1, 'x/' || gen_random_uuid(), 'x', 1, created_by FROM purchase_orders WHERE id = $2`, [`${RUN}-001`, po1.id]).catch((e) => e);
  check('DB unique constraint itself refuses a duplicate PO number', dup.code === '23505', dup.message);
  const lower = await pool.query(`INSERT INTO purchase_orders (po_number, pdf_path, pdf_filename, pdf_size_bytes, created_by)
    SELECT $1, 'x/' || gen_random_uuid(), 'x', 1, created_by FROM purchase_orders WHERE id = $2`, [`${RUN.toLowerCase()}-001`, po1.id]).catch((e) => e);
  check('DB refuses a non-normalised (lowercase) PO number', lower.code === '23514', lower.message);
  const rls = (await pool.query("SELECT bool_and(relrowsecurity) AS on FROM pg_class WHERE relname IN ('purchase_orders','po_line_items') AND relnamespace = 'public'::regnamespace")).rows[0];
  check('RLS is on for purchase_orders and po_line_items', rls.on === true);
} finally {
  // Clean up: storage objects first, then rows (lines cascade).
  const storage = createStorage();
  const { rows } = await pool.query("SELECT id, pdf_path FROM purchase_orders WHERE po_number LIKE $1", [`${RUN}%`]);
  for (const row of rows) await storage.remove(row.pdf_path).catch(() => {});
  await pool.query("DELETE FROM purchase_orders WHERE po_number LIKE $1", [`${RUN}%`]);
  const left = (await pool.query("SELECT count(*) AS n FROM purchase_orders WHERE po_number LIKE $1", [`${RUN}%`])).rows[0].n;
  check('clean-up: test POs and PDFs removed', left === 0);
  await pool.end();
}

const failed = results.filter((x) => !x.ok);
for (const x of results) console.log(`${x.ok ? 'PASS' : 'FAIL'}  ${x.name}${x.ok ? '' : `\n        -> ${x.detail}`}`);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
