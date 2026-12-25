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
};

export class ExtractionError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.name = 'ExtractionError';
    this.code = MESSAGES[code] ? code : 'failed';
    this.userMessage = MESSAGES[this.code];
  }
}
