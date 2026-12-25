// OCR for one PDF, in its own short-lived child process (see ocrRunner.js).
//
// Why a child process: OCR is slow and memory-hungry. In a separate process
// it can't block the web server, it runs at low priority, the parent can
// pause it or kill it at any moment, and when it exits the operating system
// takes back every byte (pdf.js, the canvas library and Tesseract's
// WebAssembly memory included).
//
// One page at a time: render the page to an image, clean the image up, run
// Tesseract, convert the words, then drop every buffer of that page before
// the next one starts.
//
// Messages to the parent:
//   { type: 'pages', count }
//   { type: 'page', page, words, stats: { ms, pixels, angle, rssAnonMb, rssPeakMb } }
//   { type: 'done', stats: { ms, initMs } }
//   { type: 'error', code, detail }
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { prepareForOcr, toGray, toPgm } from './preprocess.js';
import { wordsFromOcr } from './ocrWords.js';

const require = createRequire(import.meta.url);

// Private (anonymous) memory and peak resident memory of this process, in MB.
// Linux only; elsewhere the Node.js figure is used.
function memory() {
  try {
    const s = fs.readFileSync('/proc/self/status', 'utf8');
    const kb = (k) => Number(s.match(new RegExp(`${k}:\\s+(\\d+)`))?.[1] ?? 0);
    return { anon: Math.round(kb('RssAnon') / 1024), peak: Math.round(kb('VmHWM') / 1024) };
  } catch {
    const rss = Math.round(process.memoryUsage().rss / 1048576);
    return { anon: rss, peak: rss };
  }
}

const send = (msg) => new Promise((resolve) => process.send(msg, resolve));

async function run({ pdf, options }) {
  const started = Date.now();
  const { maxPages, dpi, maxPixels, maxImagePixels, psm, langPath } = options;

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { createCanvas } = require('@napi-rs/canvas');
  const Tesseract = require('tesseract.js');

  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: pdf,
      isEvalSupported: false,  // never compile code from the PDF
      useSystemFonts: false,
      disableAutoFetch: true,
      disableStream: true,
      maxImageSize: maxImagePixels, // a huge embedded photo is not decoded at all
      verbosity: 0,
    }).promise;
  } catch (err) {
    const code = err?.name === 'PasswordException' ? 'password' : 'damaged';
    await send({ type: 'error', code, detail: `${err?.name}: ${err?.message}` });
    return;
  }
  if (doc.numPages > maxPages) {
    await send({ type: 'error', code: 'ocr_too_many_pages', detail: `${doc.numPages} pages` });
    await doc.destroy();
    return;
  }
  await send({ type: 'pages', count: doc.numPages });

  // The English model ships with the app (backend/tessdata), so nothing is
  // downloaded and nothing is cached on disk.
  const worker = await Tesseract.createWorker('eng', Tesseract.OEM.LSTM_ONLY, {
    langPath,
    gzip: true,
    cacheMethod: 'none',
  });
  await worker.setParameters({
    tessedit_pageseg_mode: String(psm),
    user_defined_dpi: String(dpi),
  });
  const initMs = Date.now() - started;

  for (let p = 1; p <= doc.numPages; p++) {
    const pageStarted = Date.now();
    const page = await doc.getPage(p);
    const base = page.getViewport({ scale: 1 });
    // Render at `dpi`, but never above `maxPixels` (large page sizes get a lower resolution).
    const scale = Math.min(dpi / 72, Math.sqrt(maxPixels / (base.width * base.height)));
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.round(viewport.width));
    const height = Math.max(1, Math.round(viewport.height));

    let canvas = createCanvas(width, height);
    let ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    await page.render({ canvasContext: ctx, viewport, canvas }).promise;
    let gray = toGray(ctx.getImageData(0, 0, width, height).data, width, height);
    // Free the page's colour image and pdf.js's decoded images now.
    canvas.width = 1;
    canvas.height = 1;
    canvas = null;
    ctx = null;
    page.cleanup();

    const prepared = prepareForOcr(gray, width, height);
    gray = null;
    let image = toPgm(prepared.gray, prepared.width, prepared.height);
    prepared.gray = null;
    // Free the colour image, the gray copies and the clean-up's working arrays
    // before Tesseract grows its own memory, so the two never add up.
    if (global.gc) global.gc();

    const { data } = await worker.recognize(image, {}, { blocks: true, text: false });
    image = null;
    const words = wordsFromOcr(data.blocks, { page: p, scale, offsetX: prepared.crop.x, offsetY: prepared.crop.y });
    // The words stand alone: drop Tesseract's result tree before the next page.
    data.blocks = null;
    if (global.gc) global.gc();

    const mem = memory();
    await send({
      type: 'page',
      page: p,
      words,
      stats: {
        ms: Date.now() - pageStarted,
        pixels: width * height,
        ocrPixels: prepared.width * prepared.height,
        angle: prepared.angle,
        rssAnonMb: mem.anon,
        rssPeakMb: mem.peak,
      },
    });
  }

  await worker.terminate();
  await doc.destroy();
  await send({ type: 'done', stats: { ms: Date.now() - started, initMs } });
}

process.once('message', (msg) => {
  run(msg)
    .catch((err) => send({ type: 'error', code: 'failed', detail: `${err?.name}: ${err?.message}`.slice(0, 300) }))
    .finally(() => process.exit(0));
});
