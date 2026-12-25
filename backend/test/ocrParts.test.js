// Unit tests for the OCR building blocks that don't need Tesseract:
// image clean-up, Tesseract output -> words, review flags, and the job queue
// (with a fake OCR runner, so queueing rules are tested quickly and exactly).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSkewAngle, rotate, prepareForOcr, toPgm } from '../src/extraction/ocr/preprocess.js';
import { wordsFromOcr } from '../src/extraction/ocr/ocrWords.js';
import { reviewOcr, hasConfusableCharacters, hasUnexpectedCharacters, LOW_CONFIDENCE } from '../src/extraction/review.js';
import { createJob, getJob, cancelJob, jobView, configureJobs, jobsState } from '../src/extraction/ocr/jobs.js';
import { readTextLayer } from '../src/extraction/textLayer.js';
import { samplePoPdf } from './helpers/makePdf.js';

// ------------------------------------------------------------ image clean-up

// A white page with rows of dark "text" bars, optionally tilted.
function fakePage(W, H, tilt = 0) {
  let g = new Uint8Array(W * H).fill(235);
  for (let row = 0; row < 12; row++) {
    const y0 = 80 + row * 40;
    for (let y = y0; y < y0 + 12; y++) for (let x = 60; x < W - 60; x++) if ((x >> 4) % 3) g[y * W + x] = 30;
  }
  if (tilt) g = rotate(g, W, H, -tilt);
  return g;
}

test('skew: a page tilted by 3 degrees is measured as about 3 degrees', () => {
  const W = 800;
  const H = 600;
  for (const tilt of [3, -2, 0]) {
    const angle = findSkewAngle(fakePage(W, H, tilt), W, H);
    assert.ok(Math.abs(angle - tilt) <= 0.3, `tilt ${tilt}: measured ${angle}`);
  }
});

test('clean-up straightens the page and removes a dark frame, but keeps a dark header inside the page', () => {
  const W = 800;
  const H = 600;
  const g = fakePage(W, H, 2);
  // A dark "table" around the paper (as in a phone photo)...
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x < 40 || x >= W - 40 || y < 30 || y >= H - 30) g[y * W + x] = 50;
  // ...and a dark filled header bar with white text inside the page.
  for (let y = 440; y < 470; y++) for (let x = 200; x < 600; x++) g[y * W + x] = (x >> 3) % 2 && y > 448 && y < 462 ? 250 : 40;
  const r = prepareForOcr(g, W, H);
  assert.ok(Math.abs(r.angle - 2) <= 0.3, `angle ${r.angle}`);
  // No dark pixels left along the edges of the result (frame gone).
  const edgeDark = [0, r.width - 1].some((x) => { for (let y = 0; y < r.height; y++) if (r.gray[y * r.width + x] < 128) return true; return false; });
  assert.equal(edgeDark, false, 'frame removed');
  // The dark header is still dark, its white text still white.
  const at = (x, y) => r.gray[(y - r.crop.y) * r.width + (x - r.crop.x)];
  let dark = 0;
  let light = 0;
  for (let x = 260; x < 540; x++) { if (at(x, 444) < 100) dark++; if (at(x, 455) > 160) light++; }
  assert.ok(dark > 200, `header fill kept (${dark})`);
  assert.ok(light > 50, `white text in the header kept (${light})`);
});

test('PGM output has the right header and size', () => {
  const pgm = toPgm(new Uint8Array(6).fill(9), 3, 2);
  assert.equal(pgm.subarray(0, 11).toString('ascii'), 'P5\n3 2\n255\n');
  assert.equal(pgm.length, 11 + 6);
});

// ------------------------------------------------------------ Tesseract -> words

test('OCR words: pixels -> points, baseline used, borders and specks dropped, confidence kept', () => {
  const blocks = [{ paragraphs: [{ lines: [{
    rowAttributes: { rowHeight: 40 },
    baseline: { x0: 100, y0: 500, x1: 900, y1: 500 },
    words: [
      { text: 'Glycerine', confidence: 95.6, bbox: { x0: 100, y0: 470, x1: 300, y1: 512 } }, // descender: box goes below the baseline
      { text: '|', confidence: 90, bbox: { x0: 320, y0: 460, x1: 324, y1: 520 } },
      { text: '.', confidence: 12, bbox: { x0: 330, y0: 495, x1: 334, y1: 500 } },
      { text: 'ab', confidence: 5, bbox: { x0: 340, y0: 480, x1: 360, y1: 500 } },
      { text: '25kg', confidence: 71.2, bbox: { x0: 400, y0: 470, x1: 480, y1: 500 } },
    ],
  }] }] }];
  const words = wordsFromOcr(blocks, { page: 2, scale: 2, offsetX: 10, offsetY: 20 });
  assert.deepEqual(words.map((w) => w.text), ['Glycerine', '25kg']);
  const [a, b] = words;
  assert.equal(a.page, 2);
  assert.equal(a.x0, 55);           // (100 + 10) / 2
  assert.equal(a.bottom, 260);      // baseline (500 + 20) / 2, not the descender
  assert.equal(b.bottom, a.bottom, 'same baseline, same line');
  assert.equal(a.h, 20);
  assert.equal(a.conf, 96);
  assert.equal(b.conf, 71);
});

// ------------------------------------------------------------ review flags

test('look-alike characters are spotted; normal codes and units are not', () => {
  for (const t of ['PO-2O26-101', 'HY-1l8', 'MC-0O1', 'C0FFEE']) assert.equal(hasConfusableCharacters(t), true, t);
  for (const t of ['PO-2026-101', 'MC-001', '200ml', '1kg', 'SPF50', 'HY-118', 'Rs. 120.00', 'PEP/PO/2027/0417']) assert.equal(hasConfusableCharacters(t), false, t);
});

test('number fields: a misread ₹ or a letter is unexpected; currency prefixes are fine', () => {
  for (const t of ['%2,750.00', 'X1,30,390.00', '¥1,19,800.00', '1O0', '2,68O.00']) assert.equal(hasUnexpectedCharacters(t), true, t);
  for (const t of ['₹2,750.00', 'Rs. 1,30,390.00', 'INR 500', '1,19,800.00', '-50', '500/-']) assert.equal(hasUnexpectedCharacters(t), false, t);
});

test('reviewOcr flags low confidence and odd characters per value, and changes nothing', () => {
  const fields = {
    po_number: 'PO-2O26-109', po_date: '12-12-2026', vendor_name: 'Himgiri Naturals', total: 'X1,30,390.00',
    line_items: [{ sku: 'RM-105', description: 'Rose Water', quantity: '35', unit_price: '1860.00', line_total: '30,100.00' }],
  };
  const before = structuredClone(fields);
  const conf = {
    po_number: 95, po_date: 96, vendor_name: 91, total: 66,
    line_items: [{ sku: 92, description: 88, quantity: 96, unit_price: 42, line_total: LOW_CONFIDENCE }],
  };
  const r = reviewOcr(fields, conf);
  assert.deepEqual(r.po_number, ['confusable_characters']);
  assert.deepEqual(reviewOcr({ ...fields, po_date: '15-1l-2026' }, conf).po_date, ['confusable_characters'], 'a letter inside a date');
  assert.deepEqual(r.total, ['low_confidence', 'unexpected_characters']);
  assert.equal(r.po_date, undefined);
  assert.equal(r.vendor_name, undefined);
  assert.deepEqual(r.line_items, [{ unit_price: ['low_confidence'] }]);
  assert.deepEqual(fields, before, 'values are never changed');
});

// ------------------------------------------------------------ job queue

// A controllable stand-in for the OCR process.
function fakeRunner() {
  const runs = [];
  const start = (buffer) => {
    let resolve;
    let reject;
    const result = new Promise((res, rej) => { resolve = res; reject = rej; });
    const run = {
      buffer, result, paused: 0, resumed: 0, cancelled: false,
      exited: result.then(() => {}, () => {}),
      pause() { run.paused++; },
      resume() { run.resumed++; },
      cancel() { run.cancelled = true; reject(Object.assign(new Error('cancelled'), { code: 'cancelled' })); },
      finish(words = []) { resolve({ pages: [{ page: 1 }], words, stats: { activeMs: 1, wallMs: 1, peakAnonMb: 1, pages: [] } }); },
    };
    runs.push(run);
    return run;
  };
  return { start, runs };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const finishWith = (label) => async () => ({ status: 'read', label, fields: { line_items: [] } });

test('jobs: one at a time in order, a full queue is refused, results only for their owner', async () => {
  const fake = fakeRunner();
  const undo = configureJobs({ start: fake.start, limits: { maxQueued: 1 } });
  try {
    const a = createJob({ userId: 'u1', buffer: Buffer.from('a'), finish: finishWith('a') });
    const b = createJob({ userId: 'u2', buffer: Buffer.from('b'), finish: finishWith('b') });
    assert.throws(() => createJob({ userId: 'u3', buffer: Buffer.from('c'), finish: finishWith('c') }), (e) => e.code === 'ocr_busy');
    assert.equal(fake.runs.length, 1, 'only one OCR process at a time');
    assert.equal(jobView(a).status, 'ocr_running');
    assert.deepEqual(jobView(b), { status: 'ocr_queued', job_id: b.id, waiting_for: 1 });
    assert.equal(getJob(a.id, 'u2'), null, "someone else's job is invisible");

    fake.runs[0].finish();
    await tick();
    assert.equal(jobView(a).label, 'a');
    assert.equal(fake.runs.length, 2, 'the next one starts after the first has exited');
    assert.equal(a.buffer, null, 'PDF bytes dropped');
    fake.runs[1].finish();
    await tick();
    assert.equal(jobView(b).label, 'b');
  } finally {
    undo();
  }
});

test('jobs: a new PDF from the same creator replaces their old job; cancel stops it', async () => {
  const fake = fakeRunner();
  const undo = configureJobs({ start: fake.start });
  try {
    const first = createJob({ userId: 'u1', buffer: Buffer.from('1'), finish: finishWith('1') });
    const second = createJob({ userId: 'u1', buffer: Buffer.from('2'), finish: finishWith('2') });
    assert.equal(fake.runs[0].cancelled, true);
    assert.equal(jobView(first).reason, 'cancelled');
    await tick();
    assert.equal(cancelJob(second.id, 'someone-else'), false);
    assert.equal(cancelJob(second.id, 'u1'), true);
    assert.equal(fake.runs[1].cancelled, true);
    assert.equal(getJob(second.id, 'u1'), null);
    await tick();
    assert.equal(jobsState().running, null);
  } finally {
    undo();
  }
});

test('jobs: OCR is paused while a digital PDF is read, then resumed', async () => {
  const fake = fakeRunner();
  const undo = configureJobs({ start: fake.start });
  try {
    const job = createJob({ userId: 'u1', buffer: Buffer.from('x'), finish: finishWith('x') });
    await readTextLayer(samplePoPdf({}));
    const run = fake.runs[0];
    assert.ok(run.paused >= 1, 'paused during the digital read');
    assert.equal(run.resumed, run.paused, 'resumed afterwards');
    cancelJob(job.id, 'u1');
    await tick();
  } finally {
    undo();
  }
});

test('jobs: a job nobody asks about is cancelled; a queued job that waits too long gets a busy message', async () => {
  const fake = fakeRunner();
  const undo = configureJobs({ start: fake.start, limits: { abandonedMs: 100, maxQueueWaitMs: 150 } });
  try {
    const left = createJob({ userId: 'u1', buffer: Buffer.from('x'), finish: finishWith('x') });
    const waiting = createJob({ userId: 'u2', buffer: Buffer.from('y'), finish: finishWith('y') });
    await tick(300);
    assert.equal(fake.runs[0].cancelled, true, 'abandoned job stopped');
    assert.equal(jobView(left).reason, 'cancelled');
    // The second job either timed out in the queue or started and was abandoned too:
    // either way it never runs forever.
    assert.equal(jobView(waiting).status, 'failed');
    await tick();
    assert.equal(jobsState().running, null);
  } finally {
    undo();
  }
});
