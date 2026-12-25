// Which values read by OCR must the creator look at closely? Nothing here
// changes a value: OCR mistakes are shown exactly as read, and this only adds
// a reason to highlight them. The shared checks (poChecks.js) then catch the
// numbers that don't add up.
//
//   reviewOcr(fields, confidence) -> {
//     po_number: ['low_confidence'], total: ['unexpected_characters'], ...,
//     line_items: [{ unit_price: ['low_confidence'] }, {}, ...] }
//   Only flagged values appear.
//
// Reasons:
//   low_confidence         Tesseract wasn't sure of at least one word of it.
//   confusable_characters  a letter inside a number or a digit inside a word,
//                          the classic OCR mix-ups: 0/O, 1/l/I, 5/S, 8/B, 2/Z
//                          ("PO-2O26-1O1", "HY-1l8", "C0FFEE").
//   unexpected_characters  a number field with characters a number can't
//                          have ("%2,750.00", "X1,30,390.00"): often a ₹ sign
//                          that OCR could not read.

export const LOW_CONFIDENCE = 85; // Tesseract word confidence, 0-100

const NUMBER_FIELDS = new Set(['total', 'quantity', 'unit_price', 'line_total']);
const LETTERS_LIKE_DIGITS = 'OoDQIlLiSsBZzGgTq|';
const DIGITS_LIKE_LETTERS = '0125689';
const isDigit = (c) => c >= '0' && c <= '9';
const isLetter = (c) => /\p{L}/u.test(c);

// A letter with digits on both sides, or a digit with letters on both sides.
// "1kg", "200ml", "SPF50" and "MC-001" are normal and are not flagged.
export function hasConfusableCharacters(text) {
  const s = String(text ?? '');
  for (let i = 1; i < s.length - 1; i++) {
    const [a, c, b] = [s[i - 1], s[i], s[i + 1]];
    if (LETTERS_LIKE_DIGITS.includes(c) && isDigit(a) && isDigit(b)) return true;
    if (DIGITS_LIKE_LETTERS.includes(c) && isLetter(a) && isLetter(b)) return true;
  }
  return false;
}

// A number field may hold digits, separators, a sign, a currency prefix (₹,
// Rs., INR) and a trailing "/-". Anything else is suspicious.
export function hasUnexpectedCharacters(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  const bare = s.replace(/^[+-]?\s*(?:₹|rs\.?|inr)?\s*/i, '').replace(/\s*\/-$/, '');
  return /[^\d.,\s]/.test(bare);
}

function reasonsFor(field, value, conf) {
  if (!value) return [];
  const reasons = [];
  if (typeof conf === 'number' && conf < LOW_CONFIDENCE) reasons.push('low_confidence');
  if (NUMBER_FIELDS.has(field)) {
    if (hasUnexpectedCharacters(value)) reasons.push('unexpected_characters');
  } else if (field === 'po_date') {
    if (/\d/.test(value) && value.split(/[\s\-/.,]+/).some((t) => /\d/.test(t) && /[a-z]/i.test(t))) reasons.push('confusable_characters');
  } else if (hasConfusableCharacters(value)) {
    reasons.push('confusable_characters');
  }
  return reasons;
}

export function reviewOcr(fields, confidence) {
  const out = {};
  for (const f of ['po_number', 'po_date', 'vendor_name', 'total']) {
    const r = reasonsFor(f, fields[f], confidence?.[f]);
    if (r.length) out[f] = r;
  }
  out.line_items = (fields.line_items ?? []).map((item, i) => {
    const flags = {};
    for (const f of ['sku', 'description', 'quantity', 'unit_price', 'line_total']) {
      const r = reasonsFor(f, item[f], confidence?.line_items?.[i]?.[f]);
      if (r.length) flags[f] = r;
    }
    return flags;
  });
  return out;
}

// How many values are flagged in total (for logs and the summary line).
export function countFlags(review) {
  let n = Object.keys(review).filter((k) => k !== 'line_items').length;
  for (const item of review.line_items ?? []) n += Object.keys(item).length;
  return n;
}
