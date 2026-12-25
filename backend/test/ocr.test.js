// Part 2: real OCR (pdf.js + @napi-rs/canvas + tesseract.js) on the test
// pack's scans 03, 09 and 10, compared value by value with
// expected_results.json, plus the limits that protect the server.
//
// The OCR doesn't have to be perfect, but no wrong value may pass unnoticed:
// each one must be highlighted, left empty, or caught by the shared checks.
// Set OCR_REPORT=<file> to also write the value-by-value table as Markdown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOcr, TESSDATA_DIR } from '../src/extraction/ocr/ocrRunner.js';
import { resultFromScan, extractPo } from '../src/extraction/extractPo.js';
import { UNREADABLE_MESSAGE, LIMITS } from '../src/extraction/errors.js';
import { makePdf } from './helpers/makePdf.js';
import { makeScan } from './helpers/makeScan.js';
import { evaluate } from './helpers/ocrEval.js';

const PACK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/po-test-pack');
const read = (f) => fs.readFileSync(path.join(PACK, f));
const expected = JSON.parse(read('expected_results.json'));
const SCANS = ['03_duplicate_signed_scan.pdf', '09_faint_tilted_phone_photo.pdf', '10_garbled_text_layer.pdf'];

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const ocr = (buffer, limits) => startOcr(buffer, limits ? { limits: { ...LIMITS.ocr, ...limits } } : {});

const report = [];
for (const file of SCANS) {
  test(`OCR ${file}: every value compared with expected_results; no wrong value passes unnoticed`, async () => {
    const e = expected.find((x) => x.file === file);
    const pdf = read(file);
    // Part 1 hands it over: no usable text.
    assert.equal((await extractPo(pdf)).needs_ocr, true);

    const run = ocr(pdf);
    const output = await run.result;
    const r = resultFromScan(output.words);
    assert.equal(r.status, 'read', `${file}: usable`);
    assert.equal(r.method, 'ocr');
    const ev = evaluate(r, e);
    report.push({ file, ev, stats: output.stats, confidence: r.ocr_confidence });

    assert.deepEqual(ev.unnoticed.map((u) => `${u.label}: read ${u.read}`), [], 'every wrong value is highlighted or caught by a check');
    // What OCR must get right on these scans: everything that isn't a ₹ amount.
    for (const row of ev.rows) {
      if (['total', 'unit_price', 'line_total'].includes(row.field)) continue;
      assert.equal(row.status, 'correct', `${file} ${row.label}: read "${row.read}"`);
    }
    // Every amount was either read correctly or flagged on the value itself.
    for (const row of ev.rows.filter((x) => x.status !== 'correct')) assert.equal(row.noticed, 'value', `${row.label} highlighted`);
    // Memory and time of this run (the numbers are in the report).
    assert.ok(output.stats.peakAnonMb < LIMITS.ocr.maxMemoryMb, `peak ${output.stats.peakAnonMb} MB`);
    await run.exited;
    assert.equal(alive(run.pid), false, 'the OCR process has exited');
  });
}

test('OCR 03: the PO number is read exactly, so the duplicate of 01 is caught', async () => {
  const r = resultFromScan((await ocr(read('03_duplicate_signed_scan.pdf')).result).words);
  assert.equal(r.normalized_po_number, expected.find((x) => x.file.startsWith('01')).po_number);
});

test('OCR report table (written when OCR_REPORT is set)', { skip: !process.env.OCR_REPORT }, () => {
  const lines = [];
  for (const { file, ev, stats, confidence } of report.sort((a, b) => a.file.localeCompare(b.file))) {
    lines.push(`### ${file}`, '', `${ev.correct} correct, ${ev.incorrect} incorrect, ${ev.notRead} not read. Mean OCR confidence ${confidence}. ${stats.pages.length} page(s), ${stats.wallMs} ms here, peak ${stats.peakAnonMb} MB private memory.`, '');
    lines.push('| Value | Expected | Read by OCR | Result | How the creator sees it |', '|---|---|---|---|---|');
    for (const r of ev.rows) {
      const exp = typeof r.expected === 'number' && ['total', 'unit_price', 'line_total'].includes(r.field) ? (r.expected / 100).toFixed(2) : r.expected;
      const how = r.status === 'correct' ? (r.flags.length ? `highlighted (${r.flags.join(', ')})` : '') : r.noticed === 'value'
        ? (r.status === 'not_read' ? 'empty, highlighted' : `highlighted (${[...r.flags, 'check fails'].filter((x, i) => i < r.flags.length || !r.flags.length).join(', ')})`)
        : r.noticed ? `caught by the ${r.noticed} check` : '**NOT NOTICED**';
      lines.push(`| ${r.label} | ${exp ?? ''} | ${r.read.replace(/\|/g, '\\|')} | ${r.status.replace('_', ' ')} | ${how} |`);
    }
    lines.push('');
  }
  fs.writeFileSync(process.env.OCR_REPORT, lines.join('\n'));
});

// ------------------------------------------------------------ too poor to use

test('a scan with no PO on it (blank page, or a letter) -> the exact can\'t-be-read message, empty form', async () => {
  const blank = await makeScan(makePdf([[{ rect: [60, 60, 200, 2] }]]), { dpi: 150, noise: 0.2 });
  const letter = await makeScan(makePdf([[
    { x: 60, y: 80, text: 'Dear Sir, thank you for your visit last week to our office in Pune.', size: 11 },
    { x: 60, y: 100, text: 'We look forward to working together on the new packaging range.', size: 11 },
    { x: 60, y: 120, text: 'Kind regards, the team.', size: 11 },
  ]]), { dpi: 150 });
  for (const pdf of [blank, letter]) {
    assert.equal((await extractPo(pdf)).needs_ocr, true);
    const r = resultFromScan((await ocr(pdf).result).words);
    assert.equal(r.status, 'unreadable');
    assert.equal(r.message, UNREADABLE_MESSAGE);
    assert.deepEqual(r.fields, { po_number: '', po_date: '', vendor_name: '', total: '', line_items: [] });
    assert.equal(r.method, 'manual');
  }
});

test('a scan that is almost unreadable: either refused, or every wrong value is noticed', async () => {
  const awful = await makeScan(read('01_clean_digital.pdf'), { dpi: 90, faint: 0.9, noise: 0.9, light: 0.9, angle: 4, quality: 25, seed: 7 });
  const r = resultFromScan((await ocr(awful).result).words);
  if (r.status === 'read') {
    const ev = evaluate(r, expected.find((x) => x.file.startsWith('01')));
    assert.deepEqual(ev.unnoticed.map((u) => u.label), []);
  } else {
    assert.equal(r.message, UNREADABLE_MESSAGE);
  }
});

// ------------------------------------------------------------ limits

test('pages are read one by one; memory does not grow from page to page', async () => {
  const scan = await makeScan(read('06_three_pages_40_items.pdf'), { dpi: 200, angle: 1, noise: 0.2, seed: 3 });
  const progress = [];
  const run = startOcr(scan, { onProgress: (p) => progress.push(`${p.page}/${p.pages}`) });
  const { stats } = await run.result;
  assert.deepEqual(progress, ['1/3', '2/3', '3/3']);
  assert.equal(stats.pages.length, 3);
  const mem = stats.pages.map((p) => p.rssAnonMb);
  assert.ok(Math.max(...mem) < LIMITS.ocr.maxMemoryMb, `per page ${mem.join(', ')} MB`);
  assert.ok(mem[2] <= mem[0] + 40, `page 3 (${mem[2]} MB) not much above page 1 (${mem[0]} MB)`);
});

test('too many pages -> refused with a clear message, nothing read', async () => {
  const six = makePdf(Array.from({ length: LIMITS.ocr.maxPages + 1 }, (_, i) => [{ x: 60, y: 80, text: `Page ${i + 1}` }]));
  const scan = await makeScan(six, { dpi: 72 });
  await assert.rejects(ocr(scan).result, (e) => e.code === 'ocr_too_many_pages' && /more than 5 pages/.test(e.userMessage));
});

test('a page taking too long -> stopped with a clear message, process killed', async () => {
  const run = ocr(read('09_faint_tilted_phone_photo.pdf'), { pageTimeoutMs: 300 });
  await assert.rejects(run.result, (e) => e.code === 'ocr_timeout' && /took too long/.test(e.userMessage));
  await run.exited;
  assert.equal(alive(run.pid), false);
});

test('memory over the limit -> stopped with a clear message, process killed', { skip: process.platform !== 'linux' }, async () => {
  const run = ocr(read('03_duplicate_signed_scan.pdf'), { maxMemoryMb: 60 });
  await assert.rejects(run.result, (e) => e.code === 'ocr_too_big' && /too large/.test(e.userMessage));
  await run.exited;
  assert.equal(alive(run.pid), false);
});

test('cancel stops the OCR process at once', async () => {
  const run = ocr(read('09_faint_tilted_phone_photo.pdf'));
  setTimeout(() => run.cancel(), 300);
  await assert.rejects(run.result, (e) => e.code === 'cancelled');
  await run.exited;
  assert.equal(alive(run.pid), false);
});

test('paused OCR does nothing, and time spent paused does not count towards the limit', { skip: process.platform === 'win32' }, async () => {
  const run = ocr(read('10_garbled_text_layer.pdf'), { totalTimeoutMs: 30_000, pageTimeoutMs: 30_000 });
  run.pause();
  let done = false;
  run.result.then(() => { done = true; }, () => { done = true; });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(done, false, 'nothing happens while paused');
  run.resume();
  const { stats } = await run.result;
  assert.ok(stats.wallMs - stats.activeMs >= 1000, `paused time excluded (wall ${stats.wallMs}, active ${stats.activeMs})`);
});

test('the English language file ships with the app; nothing is downloaded or cached', async () => {
  assert.ok(fs.existsSync(path.join(TESSDATA_DIR, 'eng.traineddata.gz')));
  const cwdFiles = new Set(fs.readdirSync(process.cwd()));
  await ocr(read('10_garbled_text_layer.pdf')).result;
  const added = fs.readdirSync(process.cwd()).filter((f) => !cwdFiles.has(f));
  assert.deepEqual(added, [], 'no cache file written');
});
