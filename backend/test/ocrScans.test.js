// OCR beyond the three scans in the test pack: every digital PO we have (the
// test pack's 01, 02, 04-08 and the five new layouts A-E) is turned into a
// "scan" two ways (a flatbed scan; a faint, tilted phone photo on a dark
// table, with uneven light) and read with OCR. The answers come from the same
// expected files as Part 1; nothing here is tuned to a particular document.
//
// Rules: every scan must be usable, no wrong value may pass unnoticed, and
// overall at least 85% of values must be read correctly. (Measured when this
// was written: 903 of 1006 values correct, 69 wrong, 34 not read, 0 unnoticed.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOcr } from '../src/extraction/ocr/ocrRunner.js';
import { resultFromScan } from '../src/extraction/extractPo.js';
import { makeScan } from './helpers/makeScan.js';
import { evaluate } from './helpers/ocrEval.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PACK = path.join(here, 'fixtures/po-test-pack');
const NEW = path.join(here, 'fixtures/new-layouts');
const docs = [
  ...JSON.parse(fs.readFileSync(path.join(PACK, 'expected_results.json'))).filter((e) => e.pdf_kind === 'digital').map((e) => ({ dir: PACK, e })),
  ...JSON.parse(fs.readFileSync(path.join(NEW, 'expected.json'))).map((e) => ({ dir: NEW, e })),
];
const PRESETS = {
  scan: { dpi: 200, angle: -1.2, faint: 0.2, noise: 0.2, quality: 70 },
  photo: { dpi: 150, angle: 2.5, faint: 0.45, noise: 0.35, light: 0.6, photo: true, quality: 60 },
};

const totals = { correct: 0, incorrect: 0, notRead: 0 };
let seed = 1;
for (const { dir, e } of docs) {
  for (const [kind, opts] of Object.entries(PRESETS)) {
    const s = seed++;
    test(`OCR of a ${kind} of ${e.file}: usable, nothing wrong goes unnoticed`, async () => {
      const pdf = await makeScan(fs.readFileSync(path.join(dir, e.file)), { ...opts, seed: s });
      const r = resultFromScan((await startOcr(pdf).result).words);
      assert.equal(r.status, 'read');
      const ev = evaluate(r, e);
      assert.deepEqual(ev.unnoticed.map((u) => `${u.label}: read "${u.read}", expected ${u.expected}`), []);
      totals.correct += ev.correct;
      totals.incorrect += ev.incorrect;
      totals.notRead += ev.notRead;
    });
  }
}

test('overall, at least 85% of values are read correctly', () => {
  const all = totals.correct + totals.incorrect + totals.notRead;
  const share = totals.correct / all;
  assert.ok(share >= 0.85, `${totals.correct}/${all} correct (${Math.round(share * 100)}%), ${totals.incorrect} wrong, ${totals.notRead} not read`);
});
