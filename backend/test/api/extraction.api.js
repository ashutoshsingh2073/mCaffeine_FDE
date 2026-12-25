// PDF reading through the API, on the throwaway database + fake storage.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup, PDF } from './harness.js';
import { signReceipt } from '../../src/extraction/receipt.js';
import { samplePoPdf } from '../helpers/makePdf.js';

const PACK = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/po-test-pack');
const pack = (f) => fs.readFileSync(path.join(PACK, f));

let t;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); });

const extract = (who, file, name = 'po.pdf') => {
  const r = t.req('post', '/api/pos/extract', who);
  return file ? r.attach('pdf', file, { filename: name, contentType: 'application/pdf' }) : r;
};
// Save a draft the way the browser does after reading: the fields as read
// (possibly edited) + the same file + the receipt.
const save = (who, fields, file, receipt) => {
  const r = t.req('post', '/api/pos', who).field('data', JSON.stringify(fields)).attach('pdf', file, { filename: 'po.pdf', contentType: 'application/pdf' });
  return receipt === undefined ? r : r.field('extraction_receipt', receipt);
};
const counts = async () => ({
  pos: Number((await t.pool.query('SELECT count(*) FROM purchase_orders')).rows[0].count),
  files: t.fakeStorage.files.size,
  history: Number((await t.pool.query('SELECT count(*) FROM po_history')).rows[0].count),
});
// The form's date field takes "15-11-2026"; the browser sends YYYY-MM-DD.
const asSent = (f) => ({ ...f, po_date: f.po_date.split(/[-/.]/).reverse().join('-') });

test('reading a PDF fills details, decides the method, and saves/submits nothing', async () => {
  const before = await counts();
  const r = await extract('creator1', pack('01_clean_digital.pdf'));
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'read');
  assert.equal(r.body.method, 'text_layer');
  assert.equal(r.body.fields.po_number, 'PO-2026-101');
  assert.equal(r.body.fields.total, '₹1,19,800.00');
  assert.equal(r.body.fields.line_items.length, 4);
  assert.equal(r.body.checks.ready_to_submit, true);
  assert.equal(r.body.duplicate_po_number, null);
  assert.match(r.body.receipt, /^[\w-]+\.[\w-]+$/);
  assert.deepEqual(await counts(), before, 'nothing stored: no PO, no file, no history');
});

test('saved with a valid receipt -> text_layer and the extracted total are stored', async () => {
  const file = samplePoPdf({ number: 'PO-RCPT-1', total: 'Rs. 1,000.00' });
  const r = await extract('creator1', file);
  const saved = await save('creator1', asSent(r.body.fields), file, r.body.receipt);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.po.extraction_method, 'text_layer');
  assert.equal(saved.body.po.extracted_total_paise, 100000);
  assert.equal(saved.body.po.total_changed_from_pdf, false);
  assert.equal(saved.body.po.status, 'DRAFT', 'never submitted automatically');
  const row = (await t.pool.query('SELECT extraction_method, extracted_total_paise FROM purchase_orders WHERE id = $1', [saved.body.po.id])).rows[0];
  assert.deepEqual(row, { extraction_method: 'text_layer', extracted_total_paise: 100000 });
});

test('the browser cannot choose the method: forged, tampered, wrong-file and other-user receipts are refused', async () => {
  const file = samplePoPdf({ number: 'PO-FORGE', total: 'Rs. 1,000.00' });
  const good = (await extract('creator1', file)).body.receipt;
  const [body, mac] = good.split('.');
  const claims = JSON.parse(Buffer.from(body, 'base64url'));
  const reSign = (c) => `${Buffer.from(JSON.stringify(c)).toString('base64url')}.${mac}`;
  const cases = {
    'made-up string': 'text_layer',
    'tampered total': reSign({ ...claims, t: 1 }),
    'tampered method': reSign({ ...claims, m: 'ocr' }),
    'tampered expiry': reSign({ ...claims, exp: claims.exp + 999999 }),
    'receipt for another file': (await extract('creator1', samplePoPdf({ number: 'OTHER' }))).body.receipt,
    "another user's receipt": (await extract('lead1', file)).body.receipt,
  };
  const before = await counts();
  let n = 0;
  for (const [label, receipt] of Object.entries(cases)) {
    const r = await save('creator1', { po_number: `PO-FORGE-${++n}`, total: '1,000' }, file, receipt);
    assert.equal(r.status, 400, label);
    assert.equal(r.body.field, 'extraction_receipt', label);
    assert.equal(r.body.error, 'The details read from this PDF could not be verified. Please read the PDF again before saving.', label);
  }
  assert.deepEqual(await counts(), before, 'nothing uploaded or saved for a refused receipt');
  // No receipt at all = typed by hand. A method in the JSON body is ignored.
  const typed = await save('creator1', { po_number: 'PO-FORGE-X', extraction_method: 'text_layer', extracted_total_paise: 5 }, file);
  assert.equal(typed.status, 201);
  assert.equal(typed.body.po.extraction_method, 'manual');
  assert.equal(typed.body.po.extracted_total_paise, null);
});

test('receipt is valid for 8 hours; an expired one asks to read the PDF again (never saved as manual)', async () => {
  const file = samplePoPdf({ number: 'PO-EXP', total: 'Rs. 1,000.00' });
  const realNow = Date.now;
  const issuedAgo = (ms) => { Date.now = () => realNow() - ms; try { return signReceipt({ userId: t.ids.creator1, buffer: file, method: 'text_layer', extractedTotalPaise: 100000 }); } finally { Date.now = realNow; } };
  const nearlyEight = await save('creator1', { po_number: 'PO-EXP-1', total: '900' }, file, issuedAgo(8 * 3600 * 1000 - 60_000));
  assert.equal(nearlyEight.status, 201, 'still valid after 7h59m');
  assert.equal(nearlyEight.body.po.extraction_method, 'text_layer');
  assert.equal(nearlyEight.body.po.total_changed_from_pdf, true);

  const before = await counts();
  const expired = await save('creator1', { po_number: 'PO-EXP-2', total: '900' }, file, issuedAgo(8 * 3600 * 1000 + 60_000));
  assert.equal(expired.status, 400);
  assert.equal(expired.body.field, 'extraction_receipt');
  assert.equal(expired.body.error, 'The details read from this PDF are more than 8 hours old. Please read the PDF again before saving.');
  assert.deepEqual(await counts(), before, 'nothing saved, nothing uploaded');

  // Same on edit with a replaced PDF.
  const id = nearlyEight.body.po.id;
  const put = await t.req('put', `/api/pos/${id}`, 'creator1').field('data', JSON.stringify({ po_number: 'PO-EXP-1', total: '900' }))
    .attach('pdf', file, { filename: 'po.pdf', contentType: 'application/pdf' }).field('extraction_receipt', issuedAgo(9 * 3600 * 1000));
  assert.equal(put.status, 400);
  assert.match(put.body.error, /more than 8 hours old/);
  assert.equal((await t.dbState(id)).total_paise, 90000, 'PO unchanged');

  // Reading again gives a fresh receipt that works.
  const again = await extract('creator1', file);
  const ok = await save('creator1', { po_number: 'PO-EXP-2', total: '900' }, file, again.body.receipt);
  assert.equal(ok.status, 201);
  assert.equal(ok.body.po.extracted_total_paise, 100000);
});

test('creator changes the read total -> approver sees both the PDF total and the entered total', async () => {
  const file = pack('02_wrong_po_total.pdf');
  const r = await extract('creator2', file);
  assert.deepEqual(r.body.checks.issues.map((i) => i.code), ['total_mismatch'], 'the wrong printed total is flagged, not corrected');
  assert.equal(r.body.fields.total, '₹90,500.00');
  // Saved exactly as read: submit is refused by the server's own checks.
  const draft = await save('creator2', asSent(r.body.fields), file, r.body.receipt);
  assert.equal(draft.body.po.total_paise, 9050000);
  const blocked = await t.submit('creator2', draft.body.po.id);
  assert.equal(blocked.status, 422);
  assert.deepEqual(blocked.body.issues.map((i) => i.code), ['total_mismatch']);
  // The creator corrects the total (keeping the same PDF) and submits.
  const edited = await t.edit('creator2', draft.body.po.id, { ...asSent(r.body.fields), total: '95,000.00' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.po.extraction_method, 'text_layer', 'kept: same PDF');
  assert.equal((await t.submit('creator2', draft.body.po.id)).status, 200);
  const seen = (await t.view('approver1', draft.body.po.id)).body.po;
  assert.equal(seen.extracted_total_paise, 9050000);
  assert.equal(seen.total_paise, 9500000);
  assert.equal(seen.total_changed_from_pdf, true);
  assert.equal(seen.extraction_method, 'text_layer');
});

test('replacing the PDF without a receipt resets to manual; with one, records the new reading', async () => {
  const file = samplePoPdf({ number: 'PO-REPL', total: 'Rs. 1,000.00' });
  const r = await extract('creator1', file);
  const id = (await save('creator1', asSent(r.body.fields), file, r.body.receipt)).body.po.id;
  const manual = await t.edit('creator1', id, asSent(r.body.fields), PDF);
  assert.equal(manual.body.po.extraction_method, 'manual');
  assert.equal(manual.body.po.extracted_total_paise, null);
  const next = samplePoPdf({ number: 'PO-REPL', total: 'Rs. 2,000.00' });
  const r2 = await extract('creator1', next);
  const withReceipt = await t.req('put', `/api/pos/${id}`, 'creator1').field('data', JSON.stringify(asSent(r2.body.fields)))
    .attach('pdf', next, { filename: 'v2.pdf', contentType: 'application/pdf' }).field('extraction_receipt', r2.body.receipt);
  assert.equal(withReceipt.body.po.extraction_method, 'text_layer');
  assert.equal(withReceipt.body.po.extracted_total_paise, 200000);
});

test('no usable text (scan, phone photo, garbled text) -> OCR starts in the background, nothing filled yet', async () => {
  for (const f of ['03_duplicate_signed_scan.pdf', '09_faint_tilted_phone_photo.pdf', '10_garbled_text_layer.pdf']) {
    const r = await extract('creator1', pack(f));
    assert.equal(r.status, 202, f);
    assert.match(r.body.status, /^ocr_(queued|running)$/, f);
    assert.equal(r.body.message, 'Reading the scanned PDF, this can take a minute');
    assert.match(r.body.job_id, /^[0-9a-f-]{36}$/);
    assert.equal(r.body.fields, undefined, 'no values from the text layer');
    assert.equal(r.body.receipt, undefined);
    const del = await t.req('delete', `/api/pos/extract/${r.body.job_id}`, 'creator1');
    assert.equal(del.status, 204);
  }
  // ...and the creator can still save the scan by typing the details.
  const typed = await save('creator1', { po_number: 'PO-TYPED-SCAN', total: '1,000' }, pack('09_faint_tilted_phone_photo.pdf'));
  assert.equal(typed.status, 201);
  assert.equal(typed.body.po.extraction_method, 'manual');
});

test('password-protected PDFs are refused at upload (reading and saving)', async () => {
  const locked = pack('upload_rejection_tests/password_protected.pdf');
  const before = await counts();
  for (const r of [await extract('creator1', locked), await save('creator1', { po_number: 'PO-LOCKED' }, locked)]) {
    assert.equal(r.status, 400);
    assert.equal(r.body.field, 'pdf');
    assert.equal(r.body.error, 'This PDF is password-protected. Remove the password and upload it again, or enter the details by hand.');
  }
  assert.deepEqual(await counts(), before);
});

test('broken, fake and oversized files: friendly errors, no technical details', async () => {
  const cases = [
    [pack('upload_rejection_tests/corrupted_cut_in_half.pdf'), 400],
    [pack('upload_rejection_tests/fake_pdf_really_text.pdf'), 400],
    [Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(5 * 1024 * 1024), Buffer.from('\n%%EOF')]), 413],
  ];
  for (const [file, status] of cases) {
    const r = await extract('creator1', file);
    assert.equal(r.status, status);
    assert.ok(!/Exception|stack|xref|at \w+ \(/.test(r.text), r.text);
  }
  // Damaged inside but with valid start/end markers: reading fails gracefully.
  const r = await extract('creator1', Buffer.from('%PDF-1.4\n' + 'garbage '.repeat(100) + '\n%%EOF\n'));
  assert.equal(r.status, 200);
  assert.notEqual(r.body.status, 'read');
  assert.match(r.body.message, /enter the details by hand/);
  assert.equal((await extract('creator1', null)).status, 400);
});

test('duplicate PO number is flagged while reading, and still refused on save', async () => {
  const file = pack('01_clean_digital.pdf');
  const first = await extract('creator1', file);
  assert.equal((await save('creator1', asSent(first.body.fields), file, first.body.receipt)).status, 201);
  for (const who of ['creator1', 'creator2', 'lead1']) {
    const again = await extract(who, file);
    assert.equal(again.body.duplicate_po_number, 'This PO number already exists', who);
    const r = await save(who, asSent(again.body.fields), file, again.body.receipt);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, 'This PO number already exists');
  }
});

test('only creators can read PDFs: approver1 403, anonymous 401', async () => {
  assert.equal((await extract('approver1', PDF)).status, 403);
  assert.equal((await extract(null, PDF)).status, 401);
  assert.equal((await extract('lead1', samplePoPdf())).body.status, 'read');
});

test('extracted total is locked with the rest once submitted (database trigger)', async () => {
  const file = samplePoPdf({ number: 'PO-LOCK-T', total: 'Rs. 1,000.00' });
  const r = await extract('creator1', file);
  const id = (await save('creator1', asSent(r.body.fields), file, r.body.receipt)).body.po.id;
  assert.equal((await t.submit('creator1', id)).status, 200);
  const e = await t.pool.query('UPDATE purchase_orders SET extracted_total_paise = 1 WHERE id = $1', [id]).then(() => null, (x) => x);
  assert.match(e?.message ?? '', /locked/);
  const m = await t.pool.query("UPDATE purchase_orders SET extraction_method = 'ocr' WHERE id = $1", [id]).then(() => null, (x) => x);
  assert.match(m?.message ?? '', /locked/);
});

test('reading is rate limited per user', async () => {
  const limited = await setup({ extractLimit: { windowMs: 60_000, limit: 2 } });
  try {
    const go = (who) => limited.req('post', '/api/pos/extract', who).attach('pdf', samplePoPdf({}), { filename: 'p.pdf', contentType: 'application/pdf' });
    assert.equal((await go('creator1')).status, 200);
    assert.equal((await go('creator1')).status, 200);
    const third = await go('creator1');
    assert.equal(third.status, 429);
    assert.match(third.body.error, /Too many PDFs/);
    assert.equal((await go('creator2')).status, 200, 'other users unaffected');
  } finally {
    await limited.close();
  }
});
