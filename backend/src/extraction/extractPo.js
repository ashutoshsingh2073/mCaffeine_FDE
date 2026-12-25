// Reads a PO PDF and returns details to pre-fill the form. Three separate steps:
//   1. words    textLayer.js  (Part 2 adds OCR, producing the same word list)
//   2. details  parsePo.js    (one parser for every way of reading)
//   3. checks   ../validation/poChecks.js (the same checks as typing and submit)
// Nothing is saved here and nothing is submitted.
import { readTextLayer } from './textLayer.js';
import { parsePo } from './parsePo.js';
import { ExtractionError, UNREADABLE_MESSAGE } from './errors.js';
import { normalizePoInput, runChecks, parseFlexibleDate, parseMoney } from '../validation/poChecks.js';

const emptyFields = () => ({ po_number: '', po_date: '', vendor_name: '', total: '', line_items: [] });

// What the creator's form gets when nothing could be read: an empty form.
function notRead(status, message, reason) {
  return { status, method: 'manual', message, reason, fields: emptyFields(), missing: [], checks: null, extracted_total_paise: null };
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
  if (!parsed.readable) return notRead('unreadable', UNREADABLE_MESSAGE, parsed.reason);

  // Step 3: the shared checks, on the values exactly as read.
  const { po, problems } = normalizePoInput(parsed.fields, { dateParser: parseFlexibleDate });
  const checks = runChecks(po, problems);
  const total = parseMoney(parsed.fields.total);

  return {
    status: 'read',
    method: 'text_layer',
    message: null,
    reason: null,
    fields: parsed.fields,
    missing: parsed.missing,
    checks,
    extracted_total_paise: total.error ? null : total.value,
    normalized_po_number: po.po_number,
  };
}
