// Runs inside a worker thread (see textLayer.js), so a slow or hostile PDF can
// be killed without affecting the server. Opens the PDF with pdf.js and sends
// back every word of the text layer with its position on the page.
//
// workerData: { data: Uint8Array, mode: 'words' | 'probe', maxPages, maxWords }
// Replies:    { ok: true, pages: [{ page, width, height }], words: [...] }
//          or { ok: false, code: 'password' | 'damaged' | 'too_many_pages' | 'too_much_text' | 'failed', detail }
import { parentPort, workerData } from 'node:worker_threads';

const { data, mode, maxPages, maxWords } = workerData;

function fail(code, detail) {
  parentPort.postMessage({ ok: false, code, detail: String(detail ?? '').slice(0, 300) });
}

// Splits one pdf.js text item ("Body Wash 200ml") into words, giving each word
// an x-range in proportion to its characters. Words from the same item share a
// group id, so a phrase written as one piece of text is never torn apart.
function itemWords(item, pageNo, pageHeight, group) {
  const str = item.str;
  if (!str || !str.trim()) return [];
  const [a, b, c, d, x, y] = item.transform;
  if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) return []; // rotated text: not part of a PO table
  const height = item.height || Math.hypot(c, d) || Math.abs(a) || 10;
  const charWidth = (item.width || 0) / str.length;
  const bottom = pageHeight - y;
  const words = [];
  const re = /\S+/g;
  let m;
  let prevEnd = null;
  while ((m = re.exec(str))) {
    // Spaces between this word and the previous one in the same text item.
    // Text padded with runs of spaces ("MC-001     Body Wash") is split into
    // separate cells by the parser; a single space keeps words together.
    const spaceBefore = prevEnd === null ? 0 : m.index - prevEnd;
    prevEnd = m.index + m[0].length;
    words.push({
      spaceBefore,
      text: m[0],
      page: pageNo,
      x0: x + m.index * charWidth,
      x1: x + (m.index + m[0].length) * charWidth,
      top: bottom - height,
      bottom,
      h: height,
      group,
    });
  }
  return words;
}

try {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data,
    isEvalSupported: false,   // never compile code from the PDF
    disableFontFace: true,
    useSystemFonts: false,
    disableAutoFetch: true,
    disableStream: true,
    verbosity: 0,
  }).promise;

  if (mode === 'probe') {
    parentPort.postMessage({ ok: true, pages: [], words: [] });
  } else if (doc.numPages > maxPages) {
    fail('too_many_pages', `${doc.numPages} pages`);
  } else {
    const pages = [];
    const words = [];
    let group = 0;
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      pages.push({ page: p, width: vp.width, height: vp.height });
      const content = await page.getTextContent();
      for (const item of content.items) {
        words.push(...itemWords(item, p, vp.height, ++group));
        if (words.length > maxWords) break;
      }
      page.cleanup();
      if (words.length > maxWords) break;
    }
    if (words.length > maxWords) fail('too_much_text', `${words.length}+ words`);
    else parentPort.postMessage({ ok: true, pages, words });
  }
  await doc.destroy();
} catch (err) {
  if (err?.name === 'PasswordException') fail('password', err.message);
  else if (err?.name === 'InvalidPDFException' || err?.name === 'FormatError') fail('damaged', err.message);
  else fail('failed', `${err?.name}: ${err?.message}`);
}
