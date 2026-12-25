// Real PDFs through the whole reading pipeline (pdf.js -> parser -> poChecks),
// checked against the test pack's expected_results.json, plus the limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPo } from '../src/extraction/extractPo.js';
import { readTextLayer, needsPassword, readerState } from '../src/extraction/textLayer.js';
import { UNREADABLE_MESSAGE, LIMITS } from '../src/extraction/errors.js';
import { normalizePoInput, runChecks, parseFlexibleDate } from '../src/validation/poChecks.js';
import { makePdf, samplePoPdf } from './helpers/makePdf.js';
import { buildLayouts, wordPerItem } from './fixtures/new-layouts/generate.js';

const PACK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/po-test-pack');
const read = (f) => fs.readFileSync(path.join(PACK, f));
const expected = JSON.parse(read('expected_results.json'));

// expected_flags in the pack -> the issue codes our shared checks produce
const FLAG_TO_ISSUE = {
  po_total_mismatch: 'total_mismatch@total',
  line_3_total_mismatch: 'line_mismatch@line_items[2].line_total',
  po_date_missing: 'required@po_date',
  vendor_missing: 'required@vendor_name',
  line_2_quantity_not_positive: 'not_positive@line_items[1].quantity',
  line_3_quantity_not_positive: 'not_positive@line_items[2].quantity',
  line_items_not_checked: 'line_items_not_checked@line_items',
};

for (const e of expected.filter((x) => x.pdf_kind === 'digital')) {
  test(`test pack ${e.file}: every value read as printed, the expected problems flagged`, async () => {
    const r = await extractPo(read(e.file));
    assert.equal(r.status, 'read');
    assert.equal(r.method, 'text_layer');
    // Typed view of what was read (the same conversion a hand-typed form gets).
    const { po, problems } = normalizePoInput(r.fields, { dateParser: parseFlexibleDate });
    assert.equal(po.po_number, e.po_number);
    assert.equal(po.po_date, e.po_date);
    assert.equal(po.vendor_name, e.vendor_name);
    assert.equal(po.total_paise, e.document_total_paise, 'total exactly as printed, never recalculated');
    assert.equal(r.extracted_total_paise, e.document_total_paise);
    assert.equal(po.line_items.length, e.line_items.length);
    e.line_items.forEach((l, i) => {
      const g = po.line_items[i];
      assert.equal(g.sku, l.sku, `line ${i + 1} sku`);
      assert.equal(g.description, l.description, `line ${i + 1} description`);
      assert.equal(Number(g.quantity), l.quantity, `line ${i + 1} quantity`);
      assert.equal(g.unit_price_paise, l.unit_price_paise, `line ${i + 1} unit price`);
      assert.equal(g.line_total_paise, l.line_total_paise, `line ${i + 1} line total`);
    });
    const checks = runChecks(po, problems);
    assert.deepEqual(r.checks, checks, 'extract returns the shared checks');
    const got = checks.issues.map((i) => `${i.code}@${i.field}`).sort();
    assert.deepEqual(got, e.expected_flags.map((f) => FLAG_TO_ISSUE[f]).sort());
    // 08 (no line items) is blocked until line items are added.
    assert.equal(typeof e.can_submit_without_fixing, 'boolean', 'expected_results must say yes or no');
    assert.equal(checks.ready_to_submit, e.can_submit_without_fixing);
    for (const f of ['po_date', 'vendor_name']) assert.equal(r.missing.includes(f), e[f] === null, `${f} missing flag`);
  });
}

// Five layouts the parser was NOT written against (see new-layouts/BASELINE.md
// for how the parser did on them before it was improved), each read both from
// the committed PDF and with every word as a separate piece of text.
const NEW = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/new-layouts');
const newExpected = JSON.parse(fs.readFileSync(path.join(NEW, 'expected.json')));
const { built } = buildLayouts();
function assertMatches(r, e, label) {
  assert.equal(r.status, 'read', label);
  const { po, problems } = normalizePoInput(r.fields, { dateParser: parseFlexibleDate });
  assert.equal(po.po_number, e.po_number, `${label} po_number`);
  assert.equal(po.po_date, e.po_date, `${label} po_date`);
  assert.equal(po.vendor_name, e.vendor_name, `${label} vendor`);
  assert.equal(po.total_paise, e.document_total_paise, `${label} total`);
  assert.deepEqual(po.line_items.map((l) => ({ ...l, quantity: Number(l.quantity) })), e.line_items, `${label} line items`);
  const checks = runChecks(po, problems);
  assert.deepEqual(checks.issues, [], `${label} checks`);
  assert.equal(checks.ready_to_submit, true);
}
for (const e of newExpected) {
  test(`new layout ${e.file}: read correctly`, async () => {
    assertMatches(await extractPo(fs.readFileSync(path.join(NEW, e.file))), e, e.file);
  });
  test(`new layout ${e.file}, every word a separate text piece: read correctly`, async () => {
    const { pages } = built.find((b) => b.name === e.file);
    assertMatches(await extractPo(makePdf(wordPerItem(pages))), e, `${e.file} (word per item)`);
  });
}
test('committed new-layout PDFs are exactly what the generator produces', () => {
  for (const { name, pages } of built) assert.ok(makePdf(pages).equals(fs.readFileSync(path.join(NEW, name))), name);
});

for (const f of ['03_duplicate_signed_scan.pdf', '09_faint_tilted_phone_photo.pdf', '10_garbled_text_layer.pdf']) {
  test(`test pack ${f}: can't be read from text -> exact message, empty form, manual`, async () => {
    const r = await extractPo(read(f));
    assert.equal(r.status, 'unreadable');
    assert.equal(r.message, UNREADABLE_MESSAGE);
    assert.equal(r.message, "This PDF can't be read automatically, please enter the details by hand");
    assert.equal(r.method, 'manual');
    assert.deepEqual(r.fields, { po_number: '', po_date: '', vendor_name: '', total: '', line_items: [] });
    assert.equal(r.extracted_total_paise, null);
    assert.equal(r.needs_ocr, true, 'no usable text: Part 2 reads it with OCR');
  });
}

test('digital PDFs never go to OCR', async () => {
  for (const e of expected.filter((x) => x.pdf_kind === 'digital')) assert.equal((await extractPo(read(e.file))).needs_ocr, false, e.file);
});

test('password-protected PDF is detected; normal PDFs are not', async () => {
  assert.equal(await needsPassword(read('upload_rejection_tests/password_protected.pdf')), true);
  assert.equal(await needsPassword(read('01_clean_digital.pdf')), false);
  const r = await extractPo(read('upload_rejection_tests/password_protected.pdf'));
  assert.equal(r.status, 'failed');
  assert.match(r.message, /password-protected/);
});

test('broken PDFs give a friendly message, never a technical one', async () => {
  const good = read('01_clean_digital.pdf');
  const broken = [
    read('upload_rejection_tests/corrupted_cut_in_half.pdf'),
    Buffer.concat([good.subarray(0, 400), Buffer.from('\n%%EOF\n')]),          // valid start, cut, fake EOF
    Buffer.from('%PDF-1.4\n' + 'garbage '.repeat(200) + '\n%%EOF\n'),
  ];
  for (const b of broken) {
    const r = await extractPo(b);
    assert.notEqual(r.status, 'read');
    assert.equal(r.method, 'manual');
    assert.ok(!/Exception|Error|stack|xref|undefined/.test(r.message), r.message);
    assert.deepEqual(r.fields.line_items, []);
  }
});

test(`more than ${LIMITS.maxPages} pages -> not read, clear message`, async () => {
  const pdf = makePdf(Array.from({ length: LIMITS.maxPages + 1 }, (_, i) => [{ x: 40, y: 40, text: `Page ${i + 1}` }]));
  const r = await extractPo(pdf);
  assert.equal(r.status, 'failed');
  assert.match(r.message, /more than 20 pages/);
  const ok = await readTextLayer(makePdf(Array.from({ length: LIMITS.maxPages }, () => [{ x: 40, y: 40, text: 'x' }])));
  assert.equal(ok.pages.length, LIMITS.maxPages);
});

test('reading is stopped after the time limit and the server stays responsive', async () => {
  const pdf = makePdf(Array.from({ length: 20 }, () => Array.from({ length: 60 }, (_, i) => ({ x: 40, y: 20 + i * 13, text: 'Lorem ipsum dolor sit amet consectetur '.repeat(3) }))));
  const started = Date.now();
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  await assert.rejects(readTextLayer(pdf, { timeoutMs: 30 }), (e) => e.code === 'timeout' && /took too long/.test(e.userMessage));
  clearInterval(timer);
  assert.ok(Date.now() - started < 2000, 'stopped promptly');
  assert.ok(ticks > 0, 'main thread kept running while the PDF was being read');
  const r = await extractPo(pdf, { readWords: (b) => readTextLayer(b, { timeoutMs: 30 }) });
  assert.equal(r.status, 'failed');
  assert.match(r.message, /took too long/);
});

test('PDFs are read one at a time; others wait their turn and all get read', async () => {
  assert.equal(LIMITS.maxConcurrent, 1);
  const pdf = read('06_three_pages_40_items.pdf');
  const peaks = [];
  const watch = setInterval(() => peaks.push(readerState().active), 2);
  const results = await Promise.all(Array.from({ length: 4 }, () => readTextLayer(pdf)));
  clearInterval(watch);
  assert.ok(results.every((r) => r.pages.length === 3), 'every waiting PDF was read');
  assert.equal(Math.max(...peaks), 1, 'never two at once');
  assert.deepEqual(readerState(), { active: 0, waiting: 0 });
});

test('waiting too long, or too many waiting, gives a friendly busy message', async () => {
  const saved = { ...LIMITS };
  try {
    // A slow PDF holds the reader; the next one may only wait 50 ms.
    const slow = makePdf(Array.from({ length: 20 }, () => Array.from({ length: 60 }, (_, i) => ({ x: 40, y: 20 + i * 13, text: 'Lorem ipsum dolor sit amet consectetur '.repeat(3) }))));
    LIMITS.maxWaitMs = 50;
    const first = readTextLayer(slow).catch((e) => e); // too much text: fine, it only has to keep the reader busy
    const second = readTextLayer(read('01_clean_digital.pdf'));
    await assert.rejects(second, (e) => e.code === 'busy' && /had to wait too long/.test(e.userMessage) && /enter the details by hand/.test(e.userMessage));
    assert.equal((await first).code, 'too_much_text');
    // Queue full: turned away immediately, without waiting.
    LIMITS.maxWaitMs = 10_000;
    LIMITS.maxQueued = 1;
    const a = readTextLayer(slow).catch((e) => e);
    const b = readTextLayer(read('01_clean_digital.pdf'));
    const started = Date.now();
    await assert.rejects(readTextLayer(read('01_clean_digital.pdf')), (e) => e.code === 'busy');
    assert.ok(Date.now() - started < 100, 'rejected at once');
    await Promise.all([a, b]);
    const r = await extractPo(read('01_clean_digital.pdf'));
    assert.equal(r.status, 'read', 'reader free again');
  } finally {
    Object.assign(LIMITS, saved);
  }
  assert.deepEqual(readerState(), { active: 0, waiting: 0 });
});

test('a generated PO PDF reads back exactly', async () => {
  const r = await extractPo(samplePoPdf({ number: 'PO-GEN-1', total: 'Rs. 1,000.00' }));
  assert.equal(r.fields.po_number, 'PO-GEN-1');
  assert.equal(r.fields.total, 'Rs. 1,000.00');
  assert.deepEqual(r.fields.line_items, [{ sku: 'A-1', description: 'Widget', quantity: '10', unit_price: 'Rs. 100.00', line_total: 'Rs. 1,000.00' }]);
});
