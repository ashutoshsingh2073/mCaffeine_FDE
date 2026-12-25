// Every way automatic reading can fail, with the message the creator sees.
// Technical details are logged on the server, never shown.
export const UNREADABLE_MESSAGE = "This PDF can't be read automatically, please enter the details by hand";

export const LIMITS = {
  maxPages: 20,          // a PO is a few pages; longer files aren't read automatically
  timeoutMs: 15_000,     // hard stop for one PDF (the worker thread is killed)
  maxWords: 20_000,      // more text than any PO has
  maxConcurrent: 1,      // PDFs read at the same time (one, to save memory on Render)
  maxQueued: 5,          // PDFs waiting for their turn; more are turned away at once
  maxWaitMs: 20_000,     // how long a PDF may wait for its turn
  workerMemoryMb: 192,   // heap cap for the reading thread

  // OCR of scanned PDFs (Part 2). Measured on one A4 page with the CPU
  // limited to 10% of a core, like Render's free plan: about 50 s for the
  // first page (including start-up) and a peak of about 280 MB for the OCR
  // process. See the README for the numbers.
  ocr: {
    maxPages: 5,             // scanned POs longer than this are typed by hand
    dpi: 250,                // render resolution (lower for large page sizes, see maxPixels)
    maxPixels: 6_500_000,    // per rendered page (A4 at 250 dpi is about 6 million)
    maxImagePixels: 16_800_000, // embedded photos larger than this aren't decoded (memory)
    psm: 4,                  // Tesseract layout mode: one column of lines of varying size
    pageTimeoutMs: 150_000,  // per page (the first one includes start-up)
    totalTimeoutMs: 420_000, // per PDF
    maxMemoryMb: 380,        // private memory of the OCR process; killed above this
    heapMb: 160,             // JavaScript heap of the OCR process
    maxQueued: 3,            // scanned PDFs waiting for their turn; more are turned away
    maxQueueWaitMs: 600_000, // how long a scanned PDF may wait for its turn
    resultTtlMs: 30 * 60_000, // how long a finished result is kept for the creator to collect
    abandonedMs: 120_000,    // no one asked about a job for this long: the page was closed, so it's cancelled
  },
};

const MESSAGES = {
  unreadable: UNREADABLE_MESSAGE,
  password: 'This PDF is password-protected. Remove the password and upload it again, or enter the details by hand.',
  damaged: "This PDF is damaged and can't be opened. Upload a good copy of the PO, or enter the details by hand.",
  too_many_pages: `This PDF has more than ${LIMITS.maxPages} pages, which is too long to read automatically. Please enter the details by hand.`,
  too_much_text: "This PDF has too much text to be a single PO, so it can't be read automatically. Please enter the details by hand.",
  timeout: 'Reading this PDF took too long, so it was stopped. Please enter the details by hand.',
  busy: 'Other PDFs are being read right now and yours had to wait too long. Please try again in a minute, or enter the details by hand.',
  failed: "Something went wrong while reading this PDF. Please enter the details by hand.",
  ocr_too_many_pages: `This scanned PDF has more than ${LIMITS.ocr.maxPages} pages, which is too long to read automatically. Please enter the details by hand.`,
  ocr_timeout: 'Reading this scanned PDF took too long, so it was stopped. Please enter the details by hand.',
  ocr_too_big: 'This scanned PDF is too large to read automatically. Please enter the details by hand.',
  ocr_busy: 'Several scanned PDFs are being read right now. Please try again in a few minutes, or enter the details by hand.',
  cancelled: 'Reading this PDF was cancelled.',
};

export class ExtractionError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.name = 'ExtractionError';
    this.code = MESSAGES[code] ? code : 'failed';
    this.userMessage = MESSAGES[this.code];
  }
}
