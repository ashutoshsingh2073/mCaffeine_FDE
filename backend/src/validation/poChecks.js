// PO parsing and checks: one source of truth for "is this PO correct?".
//
// Pure functions only: no Node or browser APIs, no database, no upload or form
// logic. The same file is used by:
//   - the backend, which runs it on every save (and will on submit) and is the
//     authority, whatever the browser sent;
//   - the frontend, for live hints while typing (imported via a Vite alias);
//   - later, the PDF reader: extracted text goes through the same parsers and
//     checks, so manual entry and PDF reading can never disagree.
//
// Money is always integer paise (₹1 = 100 paise). Floats are never used for
// money: amounts are parsed from strings digit by digit.
// Dates are 'YYYY-MM-DD' strings (no Date objects, so no timezone shifts).

export const TOLERANCE_PAISE = 100; // ₹1
export const MAX_LINE_ITEMS = 200;
export const MAX_PO_NUMBER_LENGTH = 50;
const LIMITS = { vendor_name: 200, sku: 64, description: 500 };
const MAX_RUPEE_DIGITS = 13; // up to ₹9,99,99,99,99,999.99, far beyond any PO
const MAX_QUANTITY_DIGITS = 9;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

// Digits with optional thousands separators in Indian (1,24,500) or
// international (124,500) grouping. Badly placed commas (1,2,4500) are refused:
// they usually mean a typo or a misread number.
const GROUPED = /^(\d{1,3}(,\d{2})*,\d{3}|\d{1,3}(,\d{3})+|\d+)$/;

function splitNumber(s, maxDecimals) {
  const m = /^([+-]?)\s*([\d,]+)(?:\.(\d+))?$/.exec(s);
  if (!m || !GROUPED.test(m[2])) return null;
  const decimals = m[3] ?? '';
  if (decimals.length > maxDecimals) return null;
  return { negative: m[1] === '-', whole: m[2].replace(/,/g, ''), decimals };
}

// "₹1,24,500.00", "Rs. 124500", "INR 1,24,500", "124,500", "1,24,500/-" and
// 124500 all become 12450000 (paise). Returns { value, error }:
//   value: integer paise, or null if empty/invalid
//   error: null, or a message if the input was not empty but not an amount.
export function parseMoney(input) {
  if (input === null || input === undefined) return { value: null, error: null };
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return { value: null, error: 'is not a valid amount' };
    input = String(input);
  }
  if (typeof input !== 'string') return { value: null, error: 'is not a valid amount' };

  let s = input.trim();
  if (s === '') return { value: null, error: null };
  let negative = false;
  if (/^[+-]/.test(s)) { negative = s[0] === '-'; s = s.slice(1).trim(); }
  s = s.replace(/^(₹|rs\.?|inr)\s*/i, '').replace(/\s*\/-$/, '').trim();

  const parts = splitNumber(s, 2);
  if (!parts || parts.whole.length > MAX_RUPEE_DIGITS) return { value: null, error: 'is not a valid amount' };
  const paise = Number(parts.whole) * 100 + Number(parts.decimals.padEnd(2, '0'));
  return { value: negative || parts.negative ? -paise : paise, error: null };
}

// Quantities may have up to 3 decimals (e.g. 2.5 kg). Returned as a normalised
// decimal string ("500", "2.5") so it is stored exactly (NUMERIC in Postgres).
export function parseQuantity(input) {
  if (input === null || input === undefined) return { value: null, error: null };
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return { value: null, error: 'is not a valid number' };
    input = String(input);
  }
  if (typeof input !== 'string') return { value: null, error: 'is not a valid number' };
  const s = input.trim();
  if (s === '') return { value: null, error: null };

  const parts = splitNumber(s, 3);
  if (!parts || parts.whole.replace(/^0+(?=\d)/, '').length > MAX_QUANTITY_DIGITS) {
    return { value: null, error: 'is not a valid number' };
  }
  const whole = parts.whole.replace(/^0+(?=\d)/, '');
  const decimals = parts.decimals.replace(/0+$/, '');
  const sign = parts.negative && (whole !== '0' || decimals) ? '-' : '';
  return { value: `${sign}${whole}${decimals ? `.${decimals}` : ''}`, error: null };
}

// "2.5" -> 2500n (thousandths, as a BigInt) for exact arithmetic.
function quantityToMilli(q) {
  const negative = q.startsWith('-');
  const [whole, dec = ''] = q.replace('-', '').split('.');
  const milli = BigInt(whole) * 1000n + BigInt(dec.padEnd(3, '0'));
  return negative ? -milli : milli;
}

function isRealDate(y, m, d) {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return false;
  const daysInMonth = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= daysInMonth[m - 1];
}
const iso = (y, m, d) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// Strict: what the API accepts. 'YYYY-MM-DD' and a real calendar date.
export function parseIsoDate(input) {
  if (input === null || input === undefined || input === '') return { value: null, error: null };
  const m = typeof input === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.trim());
  if (!m || !isRealDate(+m[1], +m[2], +m[3])) return { value: null, error: 'is not a valid date (YYYY-MM-DD)' };
  return { value: iso(+m[1], +m[2], +m[3]), error: null };
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

// Lenient: what people (and PDFs) write. Always day-month-year.
// 15-11-2026, 15/11/2026, 15.11.2026, 15 Nov 2026, 15-Nov-2026, 2026-11-15.
export function parseFlexibleDate(input) {
  if (input === null || input === undefined) return { value: null, error: null };
  if (typeof input !== 'string') return { value: null, error: 'is not a valid date' };
  const s = input.trim();
  if (s === '') return { value: null, error: null };

  let y, mo, d, m;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s))) [d, mo, y] = [+m[1], +m[2], +m[3]];
  else if ((m = /^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3,9})\.?,?[\s-]+(\d{4})$/i.exec(s))) {
    const key = m[2].toLowerCase();
    mo = MONTHS[key] ?? MONTHS[key.slice(0, 3)];
    [d, y] = [+m[1], +m[3]];
  }
  if (!mo || !isRealDate(y, mo, d)) return { value: null, error: 'is not a valid date (DD-MM-YYYY)' };
  return { value: iso(y, mo, d), error: null };
}

// PO numbers are compared case- and space-insensitively, so " po-2026-001 "
// can't slip past the duplicate check as a "different" PO.
export function normalizePoNumber(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim().replace(/\s+/g, ' ').toUpperCase();
  return s === '' ? null : s;
}

function cleanText(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim().replace(/\s+/g, ' ');
  return s === '' ? null : s;
}

// ---------------------------------------------------------------------------
// Formatting (display only)
// ---------------------------------------------------------------------------

// 'YYYY-MM-DD' -> 'DD-MM-YYYY'
export function formatDate(isoDate) {
  const m = typeof isoDate === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}

// 12450000 -> '124500.00' (for editable inputs)
export function paiseToRupeeString(paise) {
  if (paise === null || paise === undefined) return '';
  const abs = Math.abs(paise);
  return `${paise < 0 ? '-' : ''}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

// 12450000 -> '₹1,24,500.00' (Indian digit grouping)
export function formatINR(paise) {
  if (paise === null || paise === undefined) return '';
  const abs = Math.abs(paise);
  const whole = String(Math.trunc(abs / 100));
  const grouped = whole.length > 3
    ? `${whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${whole.slice(-3)}`
    : whole;
  return `${paise < 0 ? '-' : ''}₹${grouped}.${String(abs % 100).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Input normalisation
// ---------------------------------------------------------------------------

const isBlankLine = (l) =>
  ['sku', 'description', 'quantity', 'unit_price', 'line_total'].every(
    (k) => l?.[k] === undefined || l?.[k] === null || String(l[k]).trim() === '',
  );

// Turns raw input (from the form, the API, or later the PDF reader) into a
// typed PO. Never throws and never rejects: values that can't be understood
// are left empty and reported in `problems`, so a draft can still be saved.
//
// Raw shape:  { po_number, po_date ('YYYY-MM-DD'), vendor_name, total,
//               line_items: [{ sku, description, quantity, unit_price, line_total }] }
// Typed shape: same, but total_paise / unit_price_paise / line_total_paise
//              (integers) and quantity as a decimal string.
export function normalizePoInput(raw, { dateParser = parseIsoDate } = {}) {
  const problems = [];
  const r = raw && typeof raw === 'object' ? raw : {};

  const take = (field, label, result) => {
    if (result.error) problems.push({ field, code: 'invalid', message: `${label} ${result.error}` });
    return result.value;
  };

  const lines = Array.isArray(r.line_items) ? r.line_items.filter((l) => !isBlankLine(l)) : [];
  const po = {
    po_number: normalizePoNumber(r.po_number),
    po_date: take('po_date', 'PO date', dateParser(r.po_date)),
    vendor_name: cleanText(r.vendor_name),
    total_paise: take('total', 'PO total', parseMoney(r.total)),
    line_items: lines.map((l, i) => {
      const n = i + 1;
      return {
        sku: cleanText(l?.sku),
        description: cleanText(l?.description),
        quantity: take(`line_items[${i}].quantity`, `Line ${n}: quantity`, parseQuantity(l?.quantity)),
        unit_price_paise: take(`line_items[${i}].unit_price`, `Line ${n}: unit price`, parseMoney(l?.unit_price)),
        line_total_paise: take(`line_items[${i}].line_total`, `Line ${n}: line total`, parseMoney(l?.line_total)),
      };
    }),
  };
  return { po, problems };
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

// Runs every check on a typed PO. Never throws.
// Returns:
//   issues: [{ field, code, message }]   (empty = ready to submit)
//   calculated_total_paise: sum of line totals (null if any line total is missing)
//   totals_match: true/false, or null when it couldn't be checked
//   line_items_checked: false when there are no line items
//   ready_to_submit: issues.length === 0
// `problems` from normalizePoInput can be passed in so unreadable input is
// reported alongside the checks.
export function runChecks(po, problems = []) {
  const issues = [...problems];
  const add = (field, code, message) => {
    if (!issues.some((i) => i.field === field)) issues.push({ field, code, message });
  };
  const lines = po?.line_items ?? [];

  // 1. Required fields
  if (!po?.po_number) add('po_number', 'required', 'PO number is required');
  else if (po.po_number.length > MAX_PO_NUMBER_LENGTH) add('po_number', 'too_long', `PO number must be at most ${MAX_PO_NUMBER_LENGTH} characters`);
  if (!po?.po_date) add('po_date', 'required', 'PO date is required');
  if (!po?.vendor_name) add('vendor_name', 'required', 'Vendor is required');
  else if (po.vendor_name.length > LIMITS.vendor_name) add('vendor_name', 'too_long', `Vendor must be at most ${LIMITS.vendor_name} characters`);
  if (po?.total_paise === null || po?.total_paise === undefined) add('total', 'required', 'PO total is required');
  else if (po.total_paise <= 0) add('total', 'not_positive', 'PO total must be greater than 0');

  // 5. At least one line item
  if (lines.length === 0) add('line_items', 'line_items_not_checked', 'Line items not checked');
  if (lines.length > MAX_LINE_ITEMS) add('line_items', 'too_many', `A PO can have at most ${MAX_LINE_ITEMS} line items`);

  lines.forEach((l, i) => {
    const n = i + 1;
    const f = (k) => `line_items[${i}].${k}`;
    if (l.sku && l.sku.length > LIMITS.sku) add(f('sku'), 'too_long', `Line ${n}: SKU must be at most ${LIMITS.sku} characters`);
    if (l.description && l.description.length > LIMITS.description) add(f('description'), 'too_long', `Line ${n}: description is too long`);
    if (!l.sku && !l.description) add(f('description'), 'required', `Line ${n}: enter a SKU or description`);

    // 2. Quantity and unit price must be positive
    const qtyOk = l.quantity !== null && l.quantity !== undefined && quantityToMilli(l.quantity) > 0n;
    if (l.quantity === null || l.quantity === undefined) add(f('quantity'), 'required', `Line ${n}: quantity is required`);
    else if (!qtyOk) add(f('quantity'), 'not_positive', `Line ${n}: quantity must be greater than 0`);

    const priceOk = Number.isInteger(l.unit_price_paise) && l.unit_price_paise > 0;
    if (l.unit_price_paise === null || l.unit_price_paise === undefined) add(f('unit_price'), 'required', `Line ${n}: unit price is required`);
    else if (!priceOk) add(f('unit_price'), 'not_positive', `Line ${n}: unit price must be greater than 0`);

    // 3. Line maths: quantity × unit price = line total, within ₹1
    if (l.line_total_paise === null || l.line_total_paise === undefined) {
      add(f('line_total'), 'required', `Line ${n}: line total is required`);
    } else if (qtyOk && priceOk) {
      // Exact integer maths in thousandths of a paisa: no rounding, no floats.
      const expectedMilli = quantityToMilli(l.quantity) * BigInt(l.unit_price_paise);
      const diffMilli = BigInt(l.line_total_paise) * 1000n - expectedMilli;
      if ((diffMilli < 0n ? -diffMilli : diffMilli) > BigInt(TOLERANCE_PAISE) * 1000n) {
        const expected = Number((expectedMilli + 500n) / 1000n);
        add(f('line_total'), 'line_mismatch',
          `Line ${n}: ${l.quantity} × ${formatINR(l.unit_price_paise)} = ${formatINR(expected)}, but the line total is ${formatINR(l.line_total_paise)}`);
      }
    }
  });

  // 4. PO maths: sum of line totals = PO total, within ₹1
  const allLineTotals = lines.length > 0 && lines.every((l) => Number.isInteger(l.line_total_paise));
  const calculated = allLineTotals ? lines.reduce((sum, l) => sum + l.line_total_paise, 0) : null;
  let totalsMatch = null;
  if (calculated !== null && Number.isInteger(po?.total_paise)) {
    totalsMatch = Math.abs(calculated - po.total_paise) <= TOLERANCE_PAISE;
    if (!totalsMatch) {
      add('total', 'total_mismatch',
        `Line totals add up to ${formatINR(calculated)}, but the PO total is ${formatINR(po.total_paise)}`);
    }
  }

  return {
    issues,
    calculated_total_paise: calculated,
    totals_match: totalsMatch,
    line_items_checked: lines.length > 0,
    ready_to_submit: issues.length === 0,
  };
}
