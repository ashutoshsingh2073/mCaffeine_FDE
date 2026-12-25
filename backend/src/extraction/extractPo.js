// Reads a PO PDF and returns details to pre-fill the form. Three separate steps:
//   1. words    textLayer.js (digital PDFs) or ocr/ (scans), same word format
//   2. details  parsePo.js   (one parser for every way of reading)
//   3. checks   ../validation/poChecks.js (the same checks as typing and submit)
// Nothing is saved here and nothing is submitted.
//
// extractPo(buffer)        Part 1: the text layer. When it finds no usable
//                          text it says so (needs_ocr) and the route starts OCR
//                          in the background (ocr/jobs.js).
// resultFromScan(words)    Part 2: builds the result from OCR words.
import { readTextLayer } from './textLayer.js';
import { parsePo } from './parsePo.js';
import { reviewOcr, countFlags } from './review.js';
import { ExtractionError, UNREADABLE_MESSAGE } from './errors.js';
import { normalizePoInput, runChecks, parseFlexibleDate, parseMoney } from '../validation/poChecks.js';

const emptyFields = () => ({ po_number: '', po_date: '', vendor_name: '', total: '', line_items: [] });

// What the creator's form gets when nothing could be read: an empty form.
export function notRead(status, message, reason) {
  return {
    status, method: 'manual', message, reason, fields: emptyFields(), missing: [], checks: null,
    extracted_total_paise: null, review: null, needs_ocr: false,
  };
}

// OCR is tried when the text layer has no usable text: none at all, garbled
// text, or only a few stray words that aren't a PO (a scanner's stamp, "Page 1").
const STRAY_WORDS = 60;
function needsOcr(parsed, words) {
  return parsed.reason === 'no_text' || parsed.reason === 'garbled'
    || (parsed.reason === 'not_a_po' && words.length < STRAY_WORDS);
}

function readResult(parsed, method) {
  // Step 3: the shared checks, on the values exactly as read.
  const { po, problems } = normalizePoInput(parsed.fields, { dateParser: parseFlexibleDate });
  const checks = runChecks(po, problems);
  const total = parseMoney(parsed.fields.total);
  return {
    status: 'read',
    method,
    message: null,
    reason: null,
    fields: parsed.fields,
    missing: parsed.missing,
    checks,
    extracted_total_paise: total.error ? null : total.value,
    normalized_po_number: po.po_number,
    review: null,
    needs_ocr: false,
  };
}

export async function extractPo(buffer, { readWords = readTextLayer } = {}) {
  let words;
  try {
    ({ words } = await readWords(buffer));
  } catch (err) {
    if (err instanceof ExtractionError) return notRead('failed', err.userMessage, err.code);
    throw err;
  }

  const parsed = parsePo(words);
  if (!parsed.readable) {
    return { ...notRead('unreadable', UNREADABLE_MESSAGE, parsed.reason), needs_ocr: needsOcr(parsed, words) };
  }
  return readResult(parsed, 'text_layer');
}

// ------------------------------------------------------------------ OCR

// A scan is "too poor to use" when, on average, Tesseract is unsure of its
// words, or when hardly anything of a PO was found.
export const MIN_MEAN_CONFIDENCE = 50;

export function meanConfidence(words) {
  let chars = 0;
  let sum = 0;
  for (const w of words) {
    chars += w.text.length;
    sum += w.text.length * (w.conf ?? 0);
  }
  return chars ? sum / chars : 0;
}

export function resultFromScan(words) {
  const mean = meanConfidence(words);
  if (mean < MIN_MEAN_CONFIDENCE) return { ...notRead('unreadable', UNREADABLE_MESSAGE, 'ocr_low_confidence'), ocr_confidence: Math.round(mean) };

  const parsed = parsePo(words);
  if (!parsed.readable) return { ...notRead('unreadable', UNREADABLE_MESSAGE, parsed.reason), ocr_confidence: Math.round(mean) };

  const f = parsed.fields;
  const headerFound = ['po_number', 'po_date', 'vendor_name', 'total'].filter((k) => f[k]).length;
  if (!f.line_items.length && headerFound < 2) {
    return { ...notRead('unreadable', UNREADABLE_MESSAGE, 'ocr_nothing_found'), ocr_confidence: Math.round(mean) };
  }

  const result = readResult(parsed, 'ocr');
  result.review = reviewOcr(f, parsed.confidence);
  result.review_count = countFlags(result.review);
  result.ocr_confidence = Math.round(mean);
  return result;
}
