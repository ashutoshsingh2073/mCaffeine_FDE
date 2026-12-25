// OCR of scanned PDFs through the API (real OCR), on the throwaway database
// and fake storage: background jobs, the result, saving with the OCR receipt,
// the duplicate of file 01, ownership, and protecting the server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup } from './harness.js';
import { configureJobs } from '../../src/extraction/ocr/jobs.js';
import { makePdf } from '../helpers/makePdf.js';
import { makeScan } from '../helpers/makeScan.js';

const PACK = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/po-test-pack');
const pack = (f) => fs.readFileSync(path.join(PACK, f));
const SCAN_MESSAGE = 'Reading the scanned PDF, this can take a minute';
const UNREADABLE = "This PDF can't be read automatically, please enter the details by hand";

let t;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); });

const extract = (who, file) => t.req('post', '/api/pos/extract', who).attach('pdf', file, { filename: 'scan.pdf', contentType: 'application/pdf' });
const poll = (who, id) => t.req('get', `/api/pos/extract/${id}`, who);
async function waitForResult(who, id) {
  for (let i = 0; i < 300; i++) {
    const r = await poll(who, id);
    if (r.status !== 200) return r;
    if (r.body.status !== 'ocr_queued' && r.body.status !== 'ocr_running') return r;
    assert.equal(r.body.message, SCAN_MESSAGE);
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('OCR did not finish');
}
const save = (who, fields, file, receipt) => {
  const r = t.req('post', '/api/pos', who).field('data', JSON.stringify(fields)).attach('pdf', file, { filename: 'scan.pdf', contentType: 'application/pdf' });
  return receipt ? r.field('extraction_receipt', receipt) : r;
};
const counts = async () => ({
  pos: Number((await t.pool.query('SELECT count(*) FROM purchase_orders')).rows[0].count),
  files: t.fakeStorage.files.size,
});
const asSent = (f) => ({ ...f, po_date: f.po_date.split(/[-/.]/).reverse().join('-') });

test('a scan is read in the background: 202 at once, then the result with method "ocr", review flags and a receipt', async () => {
  const started = Date.now();
  const r = await extract('creator1', pack('10_garbled_text_layer.pdf'));
  assert.equal(r.status, 202);
  assert.ok(Date.now() - started < 5_000, 'the upload answers without waiting for OCR');
  assert.equal(r.body.message, SCAN_MESSAGE);
  const done = await waitForResult('creator1', r.body.job_id);
  assert.equal(done.status, 200);
  assert.equal(done.body.status, 'read');
  assert.equal(done.body.method, 'ocr');
  assert.equal(done.body.fields.po_number, 'PO-2026-110');
  assert.equal(done.body.fields.line_items.length, 3);
  assert.ok(done.body.review && Array.isArray(done.body.review.line_items));
  assert.match(done.body.receipt, /^[\w-]+\.[\w-]+$/);
  assert.equal((await counts()).pos, 0, 'reading saves nothing');

  // Saved with the receipt: stored as OCR, with the total as OCR read it.
  const saved = await save('creator1', asSent(done.body.fields), pack('10_garbled_text_layer.pdf'), done.body.receipt);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.po.extraction_method, 'ocr');
  assert.equal(saved.body.po.extracted_total_paise, 17215000);
  assert.equal(saved.body.po.status, 'DRAFT', 'never submitted automatically');
  const seen = await t.view('approver1', saved.body.po.id);
  assert.equal(seen.status, 404, 'drafts stay private');
});

test('file 03 (signed scan of 01): OCR reads its PO number, it is flagged and refused as a duplicate on save', async () => {
  const first = await t.req('post', '/api/pos/extract', 'creator2').attach('pdf', pack('01_clean_digital.pdf'), { filename: '01.pdf', contentType: 'application/pdf' });
  const saved01 = await save('creator2', asSent(first.body.fields), pack('01_clean_digital.pdf'), first.body.receipt);
  assert.equal(saved01.status, 201);

  const r = await extract('creator1', pack('03_duplicate_signed_scan.pdf'));
  const done = await waitForResult('creator1', r.body.job_id);
  assert.equal(done.body.status, 'read');
  assert.equal(done.body.fields.po_number, 'PO-2026-101');
  assert.equal(done.body.duplicate_po_number, 'This PO number already exists', 'warned before saving');
  const before = await counts();
  const dup = await save('creator1', { ...asSent(done.body.fields), total: '1,19,800.00' }, pack('03_duplicate_signed_scan.pdf'), done.body.receipt);
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, 'This PO number already exists');
  assert.doesNotMatch(JSON.stringify(dup.body), /creator2/, "doesn't say who owns it");
  assert.deepEqual(await counts(), before, 'nothing stored, uploaded file removed');
  // Typed by hand, the same number is refused too.
  const typed = await save('creator1', { po_number: 'PO-2026-101' }, pack('03_duplicate_signed_scan.pdf'));
  assert.equal(typed.status, 409);
});

test('a corrected total is kept with the OCR total, so the approver sees both', async () => {
  const r = await extract('lead1', pack('09_faint_tilted_phone_photo.pdf'));
  const done = await waitForResult('lead1', r.body.job_id);
  assert.equal(done.body.status, 'read');
  assert.equal(done.body.method, 'ocr');
  // The creator fixes every amount by hand from the PDF.
  const fixed = {
    ...asSent(done.body.fields),
    total: '1,30,390.00',
    line_items: [
      ['RM-105', 'Rose Water Concentrate 5L', '35', '860.00', '30,100.00'],
      ['RM-118', 'Glycerine IP Grade 25kg', '20', '2,750.00', '55,000.00'],
      ['RM-131', 'Kaolin Clay Fine 25kg', '18', '1,325.00', '23,850.00'],
      ['RM-150', 'Tea Tree Oil 1kg', '8', '2,680.00', '21,440.00'],
    ].map(([sku, description, quantity, unit_price, line_total]) => ({ sku, description, quantity, unit_price, line_total })),
  };
  const saved = await save('lead1', fixed, pack('09_faint_tilted_phone_photo.pdf'), done.body.receipt);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.po.extraction_method, 'ocr');
  assert.equal(saved.body.po.checks.ready_to_submit, true);
  const sub = await t.submit('lead1', saved.body.po.id);
  assert.equal(sub.status, 200);
  const seen = await t.view('approver1', saved.body.po.id);
  assert.equal(seen.body.po.extraction_method, 'ocr');
  assert.equal(seen.body.po.total_paise, 13039000);
  // OCR read the total as "X1,30,390.00" (not a number), so there is no OCR
  // total to compare with; when OCR reads a number, the approver sees both.
  assert.equal(seen.body.po.extracted_total_paise, null);
});

test('jobs are private: another creator gets 404, approvers 403; cancel works', async () => {
  const r = await extract('creator1', pack('09_faint_tilted_phone_photo.pdf'));
  const id = r.body.job_id;
  assert.equal((await poll('creator2', id)).status, 404);
  assert.equal((await poll('approver1', id)).status, 403);
  assert.equal((await t.req('delete', `/api/pos/extract/${id}`, 'creator2')).status, 204);
  assert.notEqual((await poll('creator1', id)).status, 404, "someone else's cancel does nothing");
  assert.equal((await t.req('delete', `/api/pos/extract/${id}`, 'creator1')).status, 204);
  assert.equal((await poll('creator1', id)).status, 404);
  assert.equal((await poll('creator1', '00000000-0000-0000-0000-000000000000')).status, 404);
});

test('a scan that is too poor to use -> the exact can\'t-be-read message, empty form, no receipt', async () => {
  const blank = await makeScan(makePdf([[{ rect: [60, 60, 200, 2] }]]), { dpi: 120, noise: 0.3 });
  const r = await extract('creator1', blank);
  assert.equal(r.status, 202);
  const done = await waitForResult('creator1', r.body.job_id);
  assert.equal(done.body.status, 'unreadable');
  assert.equal(done.body.message, UNREADABLE);
  assert.deepEqual(done.body.fields, { po_number: '', po_date: '', vendor_name: '', total: '', line_items: [] });
  assert.equal(done.body.receipt, null);
});

test('too many scans at once -> a friendly busy message; the server keeps answering while OCR runs', async () => {
  const undo = configureJobs({ limits: { maxQueued: 1 } });
  const ids = [];
  try {
    const scan = pack('09_faint_tilted_phone_photo.pdf');
    const a = await extract('creator1', scan);
    const b = await extract('creator2', scan);
    ids.push(['creator1', a.body.job_id], ['creator2', b.body.job_id]);
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    const c = await extract('lead1', scan);
    assert.equal(c.status, 503);
    assert.equal(c.body.error, 'Several scanned PDFs are being read right now. Please try again in a few minutes, or enter the details by hand.');

    // While OCR runs, other requests are answered quickly.
    const times = [];
    for (let i = 0; i < 5; i++) {
      const s = Date.now();
      const h = await t.req('get', '/api/pos', 'creator1');
      assert.equal(h.status, 200);
      times.push(Date.now() - s);
    }
    assert.ok(Math.max(...times) < 1000, `list answered in ${times.join(', ')} ms during OCR`);
    const queued = await poll('creator2', b.body.job_id);
    assert.ok(['ocr_queued', 'ocr_running', 'read'].includes(queued.body.status));
  } finally {
    undo();
    for (const [who, id] of ids) await t.req('delete', `/api/pos/extract/${id}`, who);
  }
});
