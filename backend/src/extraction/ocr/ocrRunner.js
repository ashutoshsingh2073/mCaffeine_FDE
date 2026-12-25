// Runs OCR for one PDF in a child process (ocrChild.js) and supervises it:
//  - lowest CPU priority, so the web server stays responsive on a small CPU;
//  - a time limit per page and for the whole PDF (time spent paused doesn't count);
//  - a memory limit: the child's private memory is checked every 250 ms and
//    it is killed if it goes over (Linux, i.e. Render);
//  - pause()/resume(): the child is frozen (SIGSTOP) while a digital PDF is
//    read, so only one PDF is ever being processed at a time;
//  - cancel(): kills the child at once.
// The child gets none of the server's environment (no database URL, no keys).
//
//   const run = startOcr(buffer, { onProgress })
//   run.result -> Promise<{ pages, words, stats }>   (rejects with ExtractionError)
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExtractionError, LIMITS } from '../errors.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const TESSDATA_DIR = path.resolve(here, '../../../tessdata');
const CHILD = path.join(here, 'ocrChild.js');

function childAnonMb(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const kb = Number(s.match(/RssAnon:\s+(\d+)/)?.[1]);
    return Number.isFinite(kb) ? kb / 1024 : null;
  } catch {
    return null; // not Linux, or the process is gone
  }
}

export function startOcr(buffer, { onProgress = () => {}, limits = LIMITS.ocr } = {}) {
  const child = fork(CHILD, [], {
    execArgv: [`--max-old-space-size=${limits.heapMb}`, '--expose-gc'],
    env: { NODE_ENV: process.env.NODE_ENV ?? 'production' },
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  // Resolves when the process is really gone (its memory is back with the OS).
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try { os.setPriority(child.pid, 19); } catch { /* not allowed here: run at normal priority */ }
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });

  const startedAt = Date.now();
  let pausedAt = null;
  let pausedMs = 0;
  let pageStartActive = 0;
  let peakAnonMb = 0;
  const activeMs = () => Date.now() - startedAt - pausedMs - (pausedAt ? Date.now() - pausedAt : 0);

  const pages = [];
  const words = [];
  let pageCount = null;
  let settled = false;
  let resolveResult;
  let rejectResult;
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });

  const finish = (err, value) => {
    if (settled) return;
    settled = true;
    clearInterval(watch);
    if (child.exitCode === null && child.signalCode === null) {
      if (pausedAt) try { child.kill('SIGCONT'); } catch { /* gone */ }
      child.kill('SIGKILL');
    }
    if (err) rejectResult(err);
    else resolveResult(value);
  };

  const watch = setInterval(() => {
    if (pausedAt) return;
    const mb = childAnonMb(child.pid);
    if (mb !== null) {
      peakAnonMb = Math.max(peakAnonMb, mb);
      if (mb > limits.maxMemoryMb) finish(new ExtractionError('ocr_too_big', `child used ${Math.round(mb)} MB`));
    }
    if (activeMs() - pageStartActive > limits.pageTimeoutMs) finish(new ExtractionError('ocr_timeout', `page over ${limits.pageTimeoutMs} ms`));
    else if (activeMs() > limits.totalTimeoutMs) finish(new ExtractionError('ocr_timeout', `PDF over ${limits.totalTimeoutMs} ms`));
  }, 250);
  watch.unref?.();

  child.on('message', (msg) => {
    if (settled) return;
    if (msg.type === 'pages') {
      pageCount = msg.count;
      onProgress({ page: 1, pages: pageCount });
    } else if (msg.type === 'page') {
      words.push(...msg.words);
      pages.push({ page: msg.page, ...msg.stats });
      pageStartActive = activeMs();
      if (msg.page < pageCount) onProgress({ page: msg.page + 1, pages: pageCount });
    } else if (msg.type === 'done') {
      finish(null, {
        pages: pages.map((p) => ({ page: p.page })),
        words,
        stats: { ...msg.stats, activeMs: Math.round(activeMs()), wallMs: Date.now() - startedAt, peakAnonMb: Math.round(peakAnonMb), pages },
      });
    } else if (msg.type === 'error') {
      finish(new ExtractionError(msg.code, msg.detail));
    }
  });
  child.on('error', (err) => finish(new ExtractionError('failed', err.message)));
  child.on('exit', (code, signal) => finish(new ExtractionError('failed', `OCR process ended (${code ?? signal}) ${stderr.slice(-300)}`)));

  // The PDF is copied to the child; the parent's buffer can go as soon as this returns.
  child.send({ pdf: new Uint8Array(buffer), options: {
    maxPages: limits.maxPages,
    dpi: limits.dpi,
    maxPixels: limits.maxPixels,
    maxImagePixels: limits.maxImagePixels,
    psm: limits.psm,
    langPath: TESSDATA_DIR,
  } });

  return {
    result,
    exited,
    pid: child.pid,
    pause() {
      if (settled || pausedAt || process.platform === 'win32') return;
      try { child.kill('SIGSTOP'); pausedAt = Date.now(); } catch { /* gone */ }
    },
    resume() {
      if (!pausedAt) return;
      pausedMs += Date.now() - pausedAt;
      pausedAt = null;
      try { child.kill('SIGCONT'); } catch { /* gone */ }
    },
    cancel() { finish(new ExtractionError('cancelled', 'cancelled')); },
  };
}
