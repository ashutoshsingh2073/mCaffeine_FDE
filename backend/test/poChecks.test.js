import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMoney, parseQuantity, parseIsoDate, parseFlexibleDate, normalizePoNumber,
  formatINR, formatDate, paiseToRupeeString, normalizePoInput, runChecks,
} from '../src/validation/poChecks.js';

const codes = (r) => r.issues.map((i) => `${i.field}:${i.code}`);

// The example PO from the brief (sample_1).
const sample1 = () => ({
  po_number: 'PO-2026-001', po_date: '2026-11-15', vendor_name: 'ABC Industries', total: '₹1,24,500.00',
  line_items: [
    { sku: 'MC-001', description: 'Body Wash 200ml', quantity: '500', unit_price: '₹120.00', line_total: '₹60,000.00' },
    { sku: 'MC-014', description: 'Coffee Face Scrub 100g', quantity: '300', unit_price: '₹95.00', line_total: '₹28,500.00' },
    { sku: 'HY-203', description: 'Sunscreen SPF50 50ml', quantity: '200', unit_price: '₹180.00', line_total: '₹36,000.00' },
  ],
});
const check = (raw) => { const { po, problems } = normalizePoInput(raw); return runChecks(po, problems); };

test('money: every format in the brief parses to the same paise', () => {
  for (const s of ['₹1,24,500.00', 'Rs. 124500', 'INR 1,24,500', '124,500', 'Rs 1,24,500/-', ' ₹ 124500.0 ', 'inr124500', 124500]) {
    assert.deepEqual(parseMoney(s), { value: 12450000, error: null }, String(s));
  }
});

test('money: decimals are exact, no floating point', () => {
  assert.equal(parseMoney('0.1').value, 10);
  assert.equal(parseMoney('0.29').value, 29); // 0.29 * 100 = 28.999999999999996 in floats
  assert.equal(parseMoney('1.005').value, null); // 3 decimals: not an amount
  assert.equal(parseMoney('-500').value, -50000); // parsed; the checks reject it
  assert.equal(parseMoney('99,99,99,99,99,999.99').value, 999999999999999);
});

test('money: empty is null without error; garbage is null with an error', () => {
  for (const s of ['', '   ', null, undefined]) assert.deepEqual(parseMoney(s), { value: null, error: null });
  for (const s of ['abc', '1,2,4500', '12,34', '₹', '1e5', '1.2.3', 'Rs. 12O00', NaN, {}, '99999999999999']) {
    const r = parseMoney(s);
    assert.equal(r.value, null, String(s));
    assert.ok(r.error, String(s));
  }
});

test('quantity: decimals up to 3 places, normalised string', () => {
  assert.equal(parseQuantity('500').value, '500');
  assert.equal(parseQuantity('2.500').value, '2.5');
  assert.equal(parseQuantity('1,000').value, '1000');
  assert.equal(parseQuantity('007').value, '7');
  assert.equal(parseQuantity('0').value, '0');
  assert.equal(parseQuantity('1.2345').value, null);
  assert.ok(parseQuantity('ten').error);
});

test('dates: strict ISO for the API, real calendar dates only', () => {
  assert.equal(parseIsoDate('2026-11-15').value, '2026-11-15');
  assert.equal(parseIsoDate('2028-02-29').value, '2028-02-29');
  for (const s of ['2026-02-29', '2026-13-01', '15-11-2026', '2026-11-15T00:00:00Z', '2026-1-5']) {
    assert.equal(parseIsoDate(s).value, null, s);
    assert.ok(parseIsoDate(s).error, s);
  }
});

test('dates: flexible day-month-year formats from the brief', () => {
  for (const s of ['15-11-2026', '15/11/2026', '15.11.2026', '15 Nov 2026', '15-Nov-2026', '15th November 2026', '2026-11-15']) {
    assert.equal(parseFlexibleDate(s).value, '2026-11-15', s);
  }
  assert.equal(parseFlexibleDate('05/01/2026').value, '2026-01-05'); // day first, never US order
  assert.equal(parseFlexibleDate('31/02/2026').value, null);
  assert.equal(formatDate('2026-11-15'), '15-11-2026');
});

test('formatting', () => {
  assert.equal(formatINR(12450000), '₹1,24,500.00');
  assert.equal(formatINR(5), '₹0.05');
  assert.equal(formatINR(123456789012), '₹1,23,45,67,890.12');
  assert.equal(paiseToRupeeString(12450000), '124500.00');
  assert.equal(paiseToRupeeString(-150), '-1.50');
});

test('PO number is normalised: case and spaces cannot dodge duplicates', () => {
  assert.equal(normalizePoNumber('  po-2026-001 '), 'PO-2026-001');
  assert.equal(normalizePoNumber('po  2026   001'), 'PO 2026 001');
  assert.equal(normalizePoNumber('   '), null);
});

test('sample 1 (clean PO) passes every check', () => {
  const r = check(sample1());
  assert.deepEqual(r.issues, []);
  assert.equal(r.calculated_total_paise, 12450000);
  assert.equal(r.totals_match, true);
  assert.equal(r.ready_to_submit, true);
});

test('sample 2: printed total ₹1,42,500 vs lines ₹1,24,500 is flagged', () => {
  const r = check({ ...sample1(), total: '₹1,42,500.00' });
  assert.deepEqual(codes(r), ['total:total_mismatch']);
  assert.equal(r.totals_match, false);
  assert.match(r.issues[0].message, /₹1,24,500\.00.*₹1,42,500\.00/);
});

test('typo ₹1,20,000 -> ₹12,000 on a line is caught by line maths', () => {
  const raw = sample1();
  raw.line_items[0].line_total = '6,000.00';
  const r = check(raw);
  assert.ok(codes(r).includes('line_items[0].line_total:line_mismatch'));
  assert.ok(codes(r).includes('total:total_mismatch'));
});

test('₹1 tolerance: exactly ₹1 off passes, ₹1.01 off fails (line and total)', () => {
  const raw = sample1();
  raw.line_items[0].line_total = '60,001.00';
  raw.total = '1,24,501.00';
  assert.deepEqual(check(raw).issues, []);
  raw.line_items[0].line_total = '60,001.01';
  raw.total = '1,24,501.01';
  assert.deepEqual(codes(check(raw)), ['line_items[0].line_total:line_mismatch']); // total still within ₹1 of new sum
  raw.total = '1,24,499.99'; // ₹1.02 below the new sum
  assert.ok(codes(check(raw)).includes('total:total_mismatch'));
});

test('fractional quantity maths is exact', () => {
  const r = check({ ...sample1(), total: '₹3.38', line_items: [{ sku: 'X', quantity: '2.5', unit_price: '1.35', line_total: '3.38' }] });
  assert.deepEqual(r.issues, []); // 2.5 × 1.35 = 3.375
});

test('required fields', () => {
  const r = check({ po_number: 'PO-1', line_items: [] });
  assert.deepEqual(codes(r), ['po_date:required', 'vendor_name:required', 'total:required', 'line_items:line_items_not_checked']);
  assert.equal(r.issues.at(-1).message, 'Line items not checked');
  assert.equal(r.line_items_checked, false);
  assert.equal(r.totals_match, null);
});

test('no line items: "Line items not checked", never a silent pass', () => {
  const r = check({ ...sample1(), line_items: [] });
  assert.deepEqual(r.issues.map((i) => i.message), ['Line items not checked']);
  assert.equal(r.ready_to_submit, false);
});

test('quantity and unit price must be > 0', () => {
  const raw = sample1();
  raw.line_items[0].quantity = '0';
  raw.line_items[1].unit_price = '-95';
  const r = check(raw);
  assert.ok(codes(r).includes('line_items[0].quantity:not_positive'));
  assert.ok(codes(r).includes('line_items[1].unit_price:not_positive'));
});

test('unreadable values are reported, not thrown, and blank rows are ignored', () => {
  const raw = sample1();
  raw.po_date = '15/11/2026'; // API wants ISO
  raw.line_items[0].unit_price = 'one twenty';
  raw.line_items.push({ sku: '', description: '  ', quantity: '', unit_price: '', line_total: '' });
  const { po, problems } = normalizePoInput(raw);
  assert.equal(po.po_date, null);
  assert.equal(po.line_items.length, 3);
  assert.deepEqual(problems.map((p) => p.field), ['po_date', 'line_items[0].unit_price']);
  const r = runChecks(po, problems);
  assert.equal(r.issues.find((i) => i.field === 'po_date').code, 'invalid'); // not overwritten by "required"
});

test('never throws on junk input', () => {
  for (const raw of [null, undefined, 42, 'x', [], { line_items: 'nope' }, { line_items: [null, 5, 'x'] }, { total: {} }]) {
    const { po, problems } = normalizePoInput(raw);
    assert.ok(Array.isArray(runChecks(po, problems).issues));
  }
});
