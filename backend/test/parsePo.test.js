// Unit tests for step 2 (words -> PO details), using hand-built word lists so
// every layout rule is tested without any PDF code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePo, buildLines, textQuality } from '../src/extraction/parsePo.js';

// Builds words like the text layer / OCR would: each entry is one piece of
// text at (x, y-from-top). Every word of a piece shares a group.
let group = 0;
function words(pieces, page = 1) {
  const out = [];
  for (const [x, y, text, h = 10] of pieces) {
    const g = ++group;
    const cw = h * 0.5;
    let at = 0;
    for (const part of text.split(' ')) {
      if (part) out.push({ text: part, page, x0: x + at * cw, x1: x + (at + part.length) * cw, top: y - h, bottom: y, h, group: g });
      at += part.length + 1;
    }
  }
  return out;
}
const shuffle = (xs) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = (i * 7919 + 13) % (i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const HEADER = [[40, 140, 'SKU'], [120, 140, 'Description'], [340, 140, 'Qty'], [400, 140, 'Unit Price'], [500, 140, 'Amount']];
const row = (y, sku, desc, qty, price, amount) => [[40, y, sku], [120, y, desc], [340, y, qty], [400, y, price], [500, y, amount]].filter((c) => c[2] !== '');
const basic = () => words([
  [40, 40, 'PURCHASE ORDER', 14],
  [40, 80, 'PO Number : PO-77'], [330, 80, 'PO Date : 15-11-2026'],
  [40, 100, 'Vendor : Acme Supplies'],
  ...HEADER,
  ...row(162, 'A-1', 'Widget', '10', '₹100.00', '₹1,000.00'),
  ...row(182, 'A-2', 'Gadget', '5', '₹20.00', '₹100.00'),
  [400, 220, 'PO Total : ₹1,100.00'],
]);

test('reads header fields and line items from a standard layout', () => {
  const r = parsePo(basic());
  assert.equal(r.readable, true);
  assert.deepEqual(
    { ...r.fields, line_items: undefined },
    { po_number: 'PO-77', po_date: '15-11-2026', vendor_name: 'Acme Supplies', total: '₹1,100.00', line_items: undefined },
  );
  assert.deepEqual(r.fields.line_items, [
    { sku: 'A-1', description: 'Widget', quantity: '10', unit_price: '₹100.00', line_total: '₹1,000.00' },
    { sku: 'A-2', description: 'Gadget', quantity: '5', unit_price: '₹20.00', line_total: '₹100.00' },
  ]);
  assert.deepEqual(r.missing, []);
});

test('word order in the file does not matter, only positions', () => {
  const a = parsePo(basic());
  for (let i = 0; i < 5; i++) assert.deepEqual(parsePo(shuffle(basic().reverse())).fields, a.fields);
});

test('different labels for the same field', () => {
  const cases = [
    ['Order No. : X-1', 'Supplier : Beta Ltd', 'Grand Total : 10.00'],
    ['P.O. # : X-1', 'Vendor Name : Beta Ltd', 'Total Amount : 10.00'],
    ['PO No : X-1', 'Supplier Name : Beta Ltd', 'Total : 10.00'],
    ['Purchase Order No. : X-1', 'Vendor : Beta Ltd', 'P.O. Total : 10.00'],
    ['PO # X-1', 'Vendor: Beta Ltd', 'Net Payable : 10.00'],
  ];
  for (const [num, vendor, total] of cases) {
    const r = parsePo(words([[40, 80, num], [40, 100, vendor], [330, 80, 'Date : 01-02-2026'], ...HEADER, ...row(162, 'A', 'B', '1', '10.00', '10.00'), [400, 200, total]]));
    assert.equal(r.fields.po_number, 'X-1', num);
    assert.equal(r.fields.vendor_name, 'Beta Ltd', vendor);
    assert.equal(r.fields.total, '10.00', total);
    assert.equal(r.fields.po_date, '01-02-2026');
  }
});

test('labels above their values; order date used, never the delivery date', () => {
  for (const order of [['Delivery Date', 'Order Date'], ['Order Date', 'Delivery Date']]) {
    const xs = { [order[0]]: 300, [order[1]]: 450 };
    const r = parsePo(words([
      [40, 60, 'P.O. #'], [40, 74, 'PO-9'],
      [xs['Order Date'], 60, 'Order Date'], [xs['Order Date'], 74, '3 Dec 2026'],
      [xs['Delivery Date'], 60, 'Delivery Date'], [xs['Delivery Date'], 74, '20 Dec 2026'],
      [40, 100, 'Supplier'], [40, 114, 'Mehta & Sons'], [300, 114, 'B-12, GIDC Estate, Vapi'],
      ...HEADER, ...row(162, 'A', 'B', '1', '1.00', '1.00'),
      [40, 200, 'Grand Total'], [500, 200, 'Rs. 1.00'],
    ]));
    assert.equal(r.fields.po_number, 'PO-9');
    assert.equal(r.fields.po_date, '3 Dec 2026', `layout ${order}`);
    assert.equal(r.fields.vendor_name, 'Mehta & Sons');
    assert.equal(r.fields.total, 'Rs. 1.00');
  }
});

test('"Label :" with no value is missing, and nothing below is borrowed', () => {
  const r = parsePo(words([
    [40, 80, 'PO Number : PO-1'], [330, 80, 'PO Date :'],
    [40, 100, 'Vendor :'], [100, 114, 'Some address line 42'],
    ...HEADER, ...row(162, 'A', 'B', '1', '1.00', '1.00'), [400, 200, 'PO Total : 1.00'],
  ]));
  assert.equal(r.fields.po_date, '');
  assert.equal(r.fields.vendor_name, '');
  assert.deepEqual(r.missing, ['po_date', 'vendor_name']);
});

test('wrapped descriptions join their item; numbers inside descriptions stay there', () => {
  const r = parsePo(words([
    [40, 80, 'PO Number : PO-2'], ...HEADER,
    ...row(162, 'HY-501', 'Daily Moisturiser with 5% Urea', '600', 'Rs. 145.50', 'Rs. 87,300.00'),
    [120, 174, 'and Ceramides, 100ml pump pack'],
    ...row(196, 'MC-077', 'Travel Kit Pouch 20 x 15 cm,', '75', 'Rs. 33.33', 'Rs. 2,500.00'),
    [120, 208, 'zip lock, set of 3'],
    [400, 240, 'Grand Total : Rs. 89,800.00'],
  ]));
  assert.equal(r.fields.line_items.length, 2);
  assert.equal(r.fields.line_items[0].description, 'Daily Moisturiser with 5% Urea and Ceramides, 100ml pump pack');
  assert.equal(r.fields.line_items[0].quantity, '600');
  assert.equal(r.fields.line_items[1].description, 'Travel Kit Pouch 20 x 15 cm, zip lock, set of 3');
  assert.equal(r.fields.line_items[1].quantity, '75');
});

test('tables across pages: repeated headers and brought/carried forward rows are not items', () => {
  const p1 = words([
    [40, 80, 'PO Number : PO-3'], [40, 100, 'Vendor : Multi Page Co'], ...HEADER,
    ...row(162, 'FG-1', 'One', '1', '1.00', '1.00'),
    ...row(182, 'FG-2', 'Two', '2', '1.00', '2.00'),
    [120, 210, 'Carried forward'], [500, 210, '3.00'],
    [40, 800, 'TEST DOCUMENT footer text'], [450, 800, 'Page 1 of 2'],
  ], 1);
  const p2 = words([
    [40, 40, 'PO-3 (continued)'], ...HEADER,
    [120, 162, 'Brought forward'], [500, 162, '3.00'],
    ...row(182, 'FG-1', 'One', '1', '1.00', '1.00'),  // same SKU twice: both kept
    [400, 220, 'Grand Total : 4.00'],
    [450, 800, 'Page 2 of 2'],
  ], 2);
  const r = parsePo([...p2, ...p1]);
  assert.deepEqual(r.fields.line_items.map((l) => l.sku), ['FG-1', 'FG-2', 'FG-1']);
  assert.equal(r.fields.total, '4.00');
  assert.equal(r.fields.po_number, 'PO-3');
});

test('values are returned exactly as printed; missing values are not calculated', () => {
  const r = parsePo(words([
    [40, 80, 'PO Number : PO-4'], ...HEADER,
    ...row(162, 'A', 'Zero', '0', '₹140.00', '₹0.00'),
    ...row(182, 'B', 'Negative', '-50', '₹220.00', '-₹11,000.00'),
    ...row(202, 'C', 'No total printed', '3', '₹10.00', ''),
    [400, 240, 'PO Total : ₹9,99,999.99'],
  ]));
  const [a, b, c] = r.fields.line_items;
  assert.equal(a.quantity, '0');
  assert.equal(b.quantity, '-50');
  assert.equal(b.line_total, '-₹11,000.00');
  assert.equal(c.line_total, '', 'never 3 x 10');
  assert.equal(r.fields.total, '₹9,99,999.99', 'never replaced by the sum of lines');
  assert.ok(r.missing.includes('line_items[2].line_total'));
});

test('no table -> no line items, reported missing', () => {
  const r = parsePo(words([[40, 80, 'PO Number : PO-5'], [40, 100, 'Vendor : Studio'], [40, 140, 'Design work as per annexure A.'], [400, 200, 'PO Total : 3,75,000.00']]));
  assert.equal(r.readable, true);
  assert.deepEqual(r.fields.line_items, []);
  assert.deepEqual(r.missing, ['po_date', 'line_items']);
});

test('empty, garbled and non-PO text are unreadable and leave everything empty', () => {
  const garbled = words([[40, 40, '"M" 8lm2(7'], [40, 60, '"$W$ O'], [300, 60, 'Wz6[z (!j['], [40, 80, '"WY^n^>Y99n'], [40, 100, '7z$ -j[u ]e6[ "!zj;k5P!zE Gjo l!j[ L!P5['],
    [40, 120, '9 baY))n bo6z!j;@K g;Ej 9nnuP Nsn lE$ 99s$nn lE$ s94csn$nn'], [40, 140, '=z!@6 \\ej!P lE$ 94c^49sn$nn']]);
  const prose = words([[40, 40, 'Minutes of the quarterly team meeting held on the terrace'], [40, 60, 'Attendees discussed the holiday calendar and lunch options']]);
  for (const [label, w, reason] of [['empty', [], 'no_text'], ['garbled', garbled, 'garbled'], ['not a PO', prose, 'not_a_po']]) {
    const r = parsePo(w);
    assert.equal(r.readable, false, label);
    assert.equal(r.reason, reason, label);
    assert.deepEqual(r.fields, { po_number: '', po_date: '', vendor_name: '', total: '', line_items: [] }, label);
  }
  assert.ok(textQuality(garbled).ratio < 0.5);
});

test('a few valid-looking words do not make garbled text readable', () => {
  // Word count alone is not the test: lots of tokens, mostly junk.
  const junk = Array.from({ length: 60 }, (_, i) => [40 + (i % 6) * 80, 40 + Math.floor(i / 6) * 20, i % 10 === 0 ? 'Total' : `x${i}$#(`]);
  assert.equal(parsePo(words(junk)).readable, false);
});

test('buildLines groups by position, not by file order', () => {
  const lines = buildLines(words([[300, 100, 'right'], [40, 100.8, 'left'], [40, 50, 'top']]).reverse());
  assert.deepEqual(lines.map((l) => l.text), ['top', 'left right']);
});

// ------------------------------------------------------------ boxed & new rules
const boxedGrid = () => words([
  // header grid: label | value in boxed cells (no colons)
  [46, 100, 'Purchase Order No.', 9], [150, 100, 'PEP/PO/2027/0417', 9], [306, 100, 'Delivery Date', 9], [400, 100, '21-01-2027', 9],
  [46, 122, 'Order Date', 9], [150, 122, '07-01-2027', 9], [306, 122, 'Payment Terms', 9], [400, 122, '45 days', 9],
  [46, 144, 'Supplier Name', 9], [150, 144, 'Kaveri Agro Foods', 9],
  // boxed table with centred headers, Sr. and extra columns
  [48, 194, 'Sr.', 9], [140, 194, 'Description', 9], [255, 194, 'HSN', 9], [300, 194, 'Item Code', 9], [362, 194, 'Qty', 9], [398, 194, 'UOM', 9], [447, 194, 'Rate', 9], [505, 194, 'Amount', 9],
  [52, 214, '1', 9], [74, 214, 'Filter Coffee 500g', 9], [255, 214, '090121', 9], [292, 214, 'KA-501', 9], [371, 214, '120', 9], [394, 214, 'Nos', 9], [457, 214, '210.00', 9], [513, 214, '25,200.00', 9],
  [52, 234, '2', 9], [74, 234, 'Jaggery Cubes 1kg', 9], [255, 234, '170114', 9], [292, 234, 'KA-517', 9], [376, 234, '40', 9], [394, 234, 'Box', 9], [448, 234, '1,150.00', 9], [513, 234, '46,000.00', 9],
  [74, 254, 'Grand Total', 9], [513, 254, '71,200.00', 9],
]);

test('labels inside a boxed grid and a boxed table: Purchase Order No., Order Date, Sr., Grand Total', () => {
  const r = parsePo(boxedGrid());
  assert.equal(r.fields.po_number, 'PEP/PO/2027/0417');
  assert.equal(r.fields.po_date, '07-01-2027', 'order date, not the delivery date');
  assert.equal(r.fields.vendor_name, 'Kaveri Agro Foods');
  assert.equal(r.fields.total, '71,200.00');
  assert.deepEqual(r.fields.line_items, [
    { sku: 'KA-501', description: 'Filter Coffee 500g', quantity: '120', unit_price: '210.00', line_total: '25,200.00' },
    { sku: 'KA-517', description: 'Jaggery Cubes 1kg', quantity: '40', unit_price: '1,150.00', line_total: '46,000.00' },
  ], 'HSN and UOM values never leak into SKU or quantity; Grand Total is not an item');
});

test('column headers are recognised by keyword, in any order', () => {
  const r = parsePo(words([
    [40, 80, 'PO No : X-9'],
    [40, 140, 'Material Description'], [230, 140, 'SKU Code'], [320, 140, 'Unit Cost'], [400, 140, 'Quantity (kg)'], [490, 140, 'Net Amount'],
    [40, 162, 'Kokum Extract'], [230, 162, 'SV-40'], [320, 162, '1,480.00'], [400, 162, '8.750'], [490, 162, '12,950.00'],
    [400, 200, 'Amount Payable : 12,950.00'],
  ]));
  assert.deepEqual(r.fields.line_items, [{ sku: 'SV-40', description: 'Kokum Extract', quantity: '8.750', unit_price: '1,480.00', line_total: '12,950.00' }]);
  assert.equal(r.fields.total, '12,950.00');
});

test('page totals, sub totals and tax rows are not items; the table ends at the PO total', () => {
  const r = parsePo(words([
    [40, 80, 'PO Number : X-10'], ...HEADER,
    ...row(162, 'A-1', 'Widget', '10', '100.00', '1,000.00'),
    [120, 182, 'Page Total'], [500, 182, '1,000.00'],
    [120, 202, 'Sub Total'], [500, 202, '1,000.00'],
    [120, 222, 'CGST 9%'], [500, 222, '90.00'],
    [400, 260, 'Grand Total : 1,090.00'],
  ]));
  assert.deepEqual(r.fields.line_items.map((l) => l.sku), ['A-1']);
  assert.equal(r.fields.total, '1,090.00', 'the printed grand total, as printed (the checks will flag the tax difference)');
});

test('one piece of text padded with spaces is split into columns; rule lines are ignored', () => {
  const g = ++group;
  const mono = (y, text) => {
    const out = [];
    const re = /\S+/g;
    let m;
    let prevEnd = null;
    while ((m = re.exec(text))) {
      out.push({ text: m[0], page: 1, x0: 30 + m.index * 5, x1: 30 + (m.index + m[0].length) * 5, top: y - 8, bottom: y, h: 8.6, group: g + y, spaceBefore: prevEnd === null ? 0 : m.index - prevEnd });
      prevEnd = m.index + m[0].length;
    }
    return out;
  };
  const r = parsePo([
    ...mono(60, 'Purchase Order No.: CRN/0091          Order Date: 23-02-2027'),
    ...mono(73, 'Vendor: Coastline Packaging LLP'),
    ...mono(99, '-------------------------------------------------------------'),
    ...mono(112, 'Line  Material Code  Material Description    Qty  UoM     Price      Total'),
    ...mono(125, '-------------------------------------------------------------'),
    ...mono(138, '1     PK-77          Kraft Shipper Box     1,000  Nos     18.40  18,400.00'),
    ...mono(151, '-------------------------------------------------------------'),
    ...mono(164, '                            Grand Total                   18,400.00'),
  ]);
  assert.equal(r.fields.po_number, 'CRN/0091');
  assert.equal(r.fields.po_date, '23-02-2027');
  assert.deepEqual(r.fields.line_items, [{ sku: 'PK-77', description: 'Kraft Shipper Box', quantity: '1,000', unit_price: '18.40', line_total: '18,400.00' }]);
  assert.equal(r.fields.total, '18,400.00');
});

test('separate colon, "Dated", "PO Ref. No."', () => {
  const r = parsePo(words([
    [380, 84, 'PO Ref. No.'], [428, 84, ':'], [436, 84, 'PB-26-7781'],
    [393, 99, 'Dated'], [428, 99, ':'], [436, 99, '02/02/2027'],
    [40, 110, 'Vendor Details', 9], [40, 123, 'Shree Ganesh Traders'],
    ...HEADER, ...row(200, 'A', 'B', '1', '1.00', '1.00'), [400, 240, 'Amount Payable : 1.00'],
  ]));
  assert.equal(r.fields.po_number, 'PB-26-7781');
  assert.equal(r.fields.po_date, '02/02/2027');
  assert.equal(r.fields.vendor_name, 'Shree Ganesh Traders');
  assert.equal(r.fields.total, '1.00');
});

test('a row of headings with their values underneath', () => {
  const r = parsePo(words([
    [40, 40, 'Order No.', 8], [150, 40, 'Date of Order', 8], [260, 40, 'Seller', 8], [440, 40, 'Delivery By', 8],
    [40, 57, 'SVF/2027/119'], [150, 57, '19 Jan 2027'], [260, 57, 'Sahyadri Valley Farms'], [440, 57, '31 Jan 2027'],
    ...HEADER, ...row(200, 'A', 'B', '1', '1.00', '1.00'), [400, 240, 'Total Value : 1.00'],
  ]));
  assert.equal(r.fields.po_number, 'SVF/2027/119');
  assert.equal(r.fields.po_date, '19 Jan 2027');
  assert.equal(r.fields.vendor_name, 'Sahyadri Valley Farms', 'not the neighbouring heading "Delivery By"');
});
