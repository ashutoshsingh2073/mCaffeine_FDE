// Step 1 of reading a PO: get the words out of the PDF's text layer.
//
// pdf.js runs in a separate worker thread with a memory cap and a hard time
// limit: if it takes too long the thread is terminated, so one bad PDF can
// never keep the server busy. PDFs are read one at a time (LIMITS.maxConcurrent)
// to keep memory low; others wait their turn in order, for at most
// LIMITS.maxWaitMs, and at most LIMITS.maxQueued may wait at once. A PDF that
// can't get a turn in time gets a friendly "busy" error.
//
// Output (the same shape the OCR reader will produce in Part 2):
//   { pages: [{ page, width, height }],
//     words: [{ text, page, x0, x1, top, bottom, h, group }] }   (PDF points, top-left origin)
import { Worker } from 'node:worker_threads';
import { ExtractionError, LIMITS } from './errors.js';

let active = 0;
const waiting = []; // FIFO of { grant, timer }

// OCR of scans runs in the background (ocr/jobs.js). While a digital PDF is
// being read, the OCR process is paused, so only one PDF is ever processed
// at a time and the quick read isn't slowed down by the slow one.
const readingListeners = new Set();
export function onTextReading(fn) {
  readingListeners.add(fn);
  return () => readingListeners.delete(fn);
}
function setReading(isReading) {
  for (const fn of readingListeners) {
    try { fn(isReading); } catch { /* a listener must never break reading */ }
  }
}
export const isTextReading = () => active > 0;

// Waits for a free reading slot. Resolves when it's this PDF's turn.
function acquireSlot() {
  if (active < LIMITS.maxConcurrent && waiting.length === 0) {
    active++;
    if (active === 1) setReading(true);
    return Promise.resolve();
  }
  if (waiting.length >= LIMITS.maxQueued) return Promise.reject(new ExtractionError('busy', 'queue full'));
  return new Promise((resolve, reject) => {
    const entry = {
      grant: () => { clearTimeout(entry.timer); active++; resolve(); },
      timer: setTimeout(() => {
        waiting.splice(waiting.indexOf(entry), 1);
        reject(new ExtractionError('busy', `waited over ${LIMITS.maxWaitMs} ms`));
      }, LIMITS.maxWaitMs),
    };
    waiting.push(entry);
  });
}

function releaseSlot() {
  active--;
  const next = waiting.shift();
  if (next) next.grant();
  else if (active === 0) setReading(false);
}

// For tests and logs.
export const readerState = () => ({ active, waiting: waiting.length });

async function runWorker(buffer, opts) {
  await acquireSlot();
  try {
    return await runWorkerNow(buffer, opts);
  } finally {
    releaseSlot();
  }
}

function runWorkerNow(buffer, { mode, timeoutMs, maxPages, maxWords }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(new URL('./pdfWorker.js', import.meta.url), {
      // A copy: the worker gets its own bytes, the caller's buffer is untouched.
      workerData: { data: new Uint8Array(buffer), mode, maxPages, maxWords },
      resourceLimits: { maxOldGenerationSizeMb: LIMITS.workerMemoryMb, maxYoungGenerationSizeMb: 32 },
      stdout: true,
      stderr: true,
    });
    // pdf.js may print warnings; drain and drop them.
    worker.stdout.resume();
    worker.stderr.resume();

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Wait until the thread is really gone before handing the slot on, so
      // two readers' memory never overlaps.
      worker.terminate().catch(() => {}).finally(() => fn(value));
    };
    const timer = setTimeout(() => finish(reject, new ExtractionError('timeout', `over ${timeoutMs} ms`)), timeoutMs);

    worker.once('message', (msg) => {
      if (msg?.ok) finish(resolve, { pages: msg.pages, words: msg.words });
      else finish(reject, new ExtractionError(msg?.code ?? 'failed', msg?.detail));
    });
    worker.once('error', (err) => {
      const code = err?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'too_much_text' : 'failed';
      finish(reject, new ExtractionError(code, err?.message));
    });
    worker.once('exit', (code) => finish(reject, new ExtractionError('failed', `worker exited with ${code}`)));
  });
}

export function readTextLayer(buffer, opts = {}) {
  return runWorker(buffer, {
    mode: 'words',
    timeoutMs: opts.timeoutMs ?? LIMITS.timeoutMs,
    maxPages: opts.maxPages ?? LIMITS.maxPages,
    maxWords: opts.maxWords ?? LIMITS.maxWords,
  });
}

// Does this PDF need a password to open? Cheap byte check first: only files
// that declare encryption (/Encrypt in the trailer) are opened to find out.
// PDFs that are encrypted but open without a password (owner restrictions
// only) are fine: anyone can view them.
export async function needsPassword(buffer) {
  if (!/\/Encrypt\b/.test(buffer.toString('latin1'))) return false;
  try {
    await runWorker(buffer, { mode: 'probe', timeoutMs: LIMITS.timeoutMs, maxPages: Infinity, maxWords: 0 });
    return false;
  } catch (err) {
    if (err.code === 'password') return true;
    if (err.code === 'busy' || err.code === 'timeout') throw err;
    return false; // damaged etc.: not our question here
  }
}
