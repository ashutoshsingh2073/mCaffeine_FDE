// Compares what was read from a PDF with expected_results.json, value by
// value, and says how the creator would notice each wrong value:
//   'value'     the value itself is highlighted (OCR review flag, empty and
//               marked "not found", or a check on that exact field)
//   'line'      a check on its line fails (e.g. qty × price ≠ line total)
//   'document'  only the document-level check fails (line totals ≠ PO total)
//   null        NOT noticed: the wrong value would pass silently
import {
  normalizePoInput, runChecks, parseFlexibleDate, parseMoney, parseQuantity, normalizePoNumber,
} from '../../src/validation/poChecks.js';

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const LINE_FIELDS = ['sku', 'description', 'quantity', 'unit_price', 'line_total'];

function same(field, read, expected) {
  if (!clean(read)) return null; // not read
  switch (field) {
    case 'po_number': return normalizePoNumber(read) === expected;
    case 'po_date': return parseFlexibleDate(read).value === expected;
    case 'vendor_name':
    case 'sku':
    case 'description': return clean(read) === clean(expected);
    case 'total':
    case 'unit_price':
    case 'line_total': { const m = parseMoney(read); return !m.error && m.value === expected; }
    case 'quantity': { const q = parseQuantity(read); return !q.error && q.value !== null && Number(q.value) === Number(expected); }
    default: return false;
  }
}

const EXPECTED_KEY = { total: 'document_total_paise', unit_price: 'unit_price_paise', line_total: 'line_total_paise' };

export function evaluate(result, expected) {
  const fields = result.fields;
  const { po, problems } = normalizePoInput(fields, { dateParser: parseFlexibleDate });
  const checks = runChecks(po, problems);
  const issueFields = new Set(checks.issues.map((i) => i.field));
  const review = result.review ?? {};
  const documentFlag = checks.issues.some((i) => i.field === 'total' && i.code === 'total_mismatch')
    || issueFields.has('line_items');

  const rows = [];
  const add = (label, field, read, exp, flags, path, lineIndex) => {
    const ok = same(field, read, exp);
    const status = ok === null ? 'not_read' : ok ? 'correct' : 'incorrect';
    let noticed = null;
    if (status !== 'correct') {
      if (status === 'not_read' || flags?.length || issueFields.has(path)) noticed = 'value';
      else if (lineIndex !== undefined && [...issueFields].some((f) => f.startsWith(`line_items[${lineIndex}].`))) noticed = 'line';
      else if (documentFlag) noticed = 'document';
    }
    rows.push({ label, field, expected: exp, read: clean(read), status, flags: flags ?? [], noticed });
  };

  for (const f of ['po_number', 'po_date', 'vendor_name', 'total']) {
    add(f, f, fields[f], expected[EXPECTED_KEY[f] ?? f], review[f], f);
  }
  const n = Math.max(expected.line_items.length, fields.line_items.length);
  for (let i = 0; i < n; i++) {
    const exp = expected.line_items[i];
    const got = fields.line_items[i];
    const flags = review.line_items?.[i] ?? {};
    if (!exp) {
      // A line that isn't on the PO.
      rows.push({
        label: `line ${i + 1} (extra)`, field: 'line', expected: null, read: clean(Object.values(got).join(' | ')), status: 'incorrect', flags: [],
        noticed: Object.keys(flags).length || [...issueFields].some((f) => f.startsWith(`line_items[${i}].`)) ? 'line' : documentFlag ? 'document' : null,
      });
      continue;
    }
    for (const f of LINE_FIELDS) {
      const e = f === 'quantity' ? exp.quantity : exp[EXPECTED_KEY[f] ?? f];
      add(`line ${i + 1} ${f}`, f, got?.[f], e, flags[f], `line_items[${i}].${f}`, i);
    }
  }
  const count = (s) => rows.filter((r) => r.status === s).length;
  return {
    rows,
    checks,
    correct: count('correct'),
    incorrect: count('incorrect'),
    notRead: count('not_read'),
    unnoticed: rows.filter((r) => r.status !== 'correct' && !r.noticed),
  };
}
