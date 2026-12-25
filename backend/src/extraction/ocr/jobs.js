// Background OCR jobs, so the creator never waits on a long request: the
// upload returns at once with a job id, and the page asks for the result
// every couple of seconds.
//
//  - One scanned PDF is read at a time (FIFO). At most LIMITS.ocr.maxQueued
//    wait; more are turned away with a friendly "busy" message.
//  - One job per creator: choosing another PDF cancels their previous job.
//  - While a digital PDF is being read, the running OCR is paused.
//  - A job nobody asks about for a while (the creator left the page) is
//    cancelled, so no CPU is spent on results nobody will see.
//  - The PDF bytes are dropped as soon as they've been handed to the OCR
//    process; finished results are kept for LIMITS.ocr.resultTtlMs.
//
// Jobs live in this server's memory (one Render instance); after a restart
// the page reports that the result is gone and the creator reads it again.
//
//   createJob({ userId, buffer, finish }) -> job     (throws ExtractionError('ocr_busy'))
//   getJob(id, userId)                    -> job | null   (null: unknown, or someone else's)
//   cancelJob(id, userId)                 -> boolean
//   jobView(job)                          -> what the browser sees
import { randomUUID } from 'node:crypto';
import { ExtractionError, LIMITS } from '../errors.js';
import { startOcr } from './ocrRunner.js';
import { onTextReading, isTextReading } from '../textLayer.js';
import { notRead } from '../extractPo.js';
import { logger } from '../../lib/logger.js';

const jobs = new Map();
const queue = [];
let running = null;
let options = { start: startOcr, limits: LIMITS.ocr };

// For tests: swap the OCR runner or the limits. Returns a function that undoes it.
export function configureJobs(overrides) {
  const before = options;
  options = { ...options, ...overrides, limits: { ...options.limits, ...(overrides.limits ?? {}) } };
  return () => { options = before; };
}

export const jobsState = () => ({ running: running?.id ?? null, queued: queue.length, stored: jobs.size });

onTextReading((reading) => {
  if (!running?.handle) return;
  if (reading) running.handle.pause();
  else running.handle.resume();
});

export function createJob({ userId, buffer, finish }) {
  // A creator reads one scan at a time: a new PDF replaces their old job.
  for (const job of jobs.values()) {
    if (job.userId === userId && (job.status === 'queued' || job.status === 'running')) cancel(job, 'replaced');
  }
  if (queue.length >= options.limits.maxQueued) throw new ExtractionError('ocr_busy', 'OCR queue full');

  const job = {
    id: randomUUID(),
    userId,
    status: 'queued',
    createdAt: Date.now(),
    lastSeen: Date.now(),
    buffer,
    finish,          // (ocrOutput) => Promise<result>: parse, check, sign (from the route)
    progress: null,  // { page, pages }
    result: null,
    handle: null,
  };
  job.queueTimer = setTimeout(() => {
    if (job.status !== 'queued') return;
    remove(queue, job);
    done(job, notRead('failed', new ExtractionError('ocr_busy').userMessage, 'ocr_busy'));
  }, options.limits.maxQueueWaitMs);
  job.queueTimer.unref?.();
  jobs.set(job.id, job);
  queue.push(job);
  pump();
  return job;
}

export function getJob(id, userId) {
  const job = jobs.get(id);
  if (!job || job.userId !== userId) return null;
  job.lastSeen = Date.now();
  return job;
}

export function cancelJob(id, userId) {
  const job = getJob(id, userId);
  if (!job) return false;
  if (job.status === 'queued' || job.status === 'running') cancel(job, 'cancelled by the creator');
  jobs.delete(job.id);
  return true;
}

export function jobView(job) {
  if (job.status === 'queued') {
    return { status: 'ocr_queued', job_id: job.id, waiting_for: queue.indexOf(job) + (running ? 1 : 0) };
  }
  if (job.status === 'running') {
    return { status: 'ocr_running', job_id: job.id, page: job.progress?.page ?? 1, pages: job.progress?.pages ?? null };
  }
  return { ...job.result, job_id: job.id };
}

// ------------------------------------------------------------------ internals

const remove = (list, item) => {
  const i = list.indexOf(item);
  if (i >= 0) list.splice(i, 1);
};

function cancel(job, why) {
  logger.info('OCR job cancelled', { jobId: job.id, userId: job.userId, why });
  clearTimeout(job.queueTimer);
  remove(queue, job);
  job.cancelled = true;
  job.handle?.cancel();
  done(job, notRead('failed', new ExtractionError('cancelled').userMessage, 'cancelled'));
}

function done(job, result) {
  if (job.status === 'done') return;
  job.status = 'done';
  job.result = result;
  job.buffer = null;
  job.finish = null;
  const expire = setTimeout(() => jobs.delete(job.id), options.limits.resultTtlMs);
  expire.unref?.();
}

function pump() {
  if (running || !queue.length) return;
  const job = queue.shift();
  clearTimeout(job.queueTimer);
  if (Date.now() - job.lastSeen > options.limits.abandonedMs) {
    cancel(job, 'nobody is waiting for it');
    pump();
    return;
  }
  run(job).finally(() => {
    running = null;
    pump();
  });
}

async function run(job) {
  running = job;
  job.status = 'running';
  const waited = Date.now() - job.createdAt;
  const { finish } = job;
  job.handle = options.start(job.buffer, {
    limits: options.limits,
    onProgress: (p) => { job.progress = p; },
  });
  job.buffer = null; // the OCR process has its own copy
  if (isTextReading()) job.handle.pause();

  // Cancel a job whose page has stopped asking for it.
  const watchdog = setInterval(() => {
    if (Date.now() - job.lastSeen > options.limits.abandonedMs) cancel(job, 'nobody is waiting for it');
  }, Math.min(5_000, options.limits.abandonedMs));
  watchdog.unref?.();

  try {
    const output = await job.handle.result;
    if (job.cancelled) return;
    const result = await finish(output);
    logger.info('Scanned PDF read by OCR', {
      jobId: job.id, userId: job.userId, status: result.status, reason: result.reason,
      pages: output.pages.length, waitedMs: waited, ocrMs: output.stats.activeMs, wallMs: output.stats.wallMs,
      peakMemoryMb: output.stats.peakAnonMb, confidence: result.ocr_confidence, flagged: result.review_count ?? 0,
      lines: result.fields.line_items.length,
    });
    done(job, result);
  } catch (err) {
    if (job.cancelled) return;
    const e = err instanceof ExtractionError ? err : new ExtractionError('failed', err?.message);
    logger.warn('OCR failed', { jobId: job.id, userId: job.userId, code: e.code, detail: String(err?.message ?? '').slice(0, 200) });
    done(job, notRead('failed', e.userMessage, e.code));
  } finally {
    clearInterval(watchdog);
    // The next scan starts only when this OCR process has exited, so two
    // processes' memory never adds up.
    await Promise.race([job.handle.exited, new Promise((r) => setTimeout(r, 5_000).unref?.())]);
    job.handle = null;
  }
}
