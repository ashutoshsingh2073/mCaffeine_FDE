// Generates 5 PO PDFs with layouts, labels and column orders the parser was
// NOT written against, plus expected.json with what each must read as.
// Run: node test/fixtures/new-layouts/generate.js   (tests import buildLayouts())
//
//  A  boxed header grid (label | value cells) + fully boxed table; "Purchase
//     Order No.", "Order Date" beside "Delivery Date", "Sr." column, extra
//     HSN and UOM columns, centred headers, "Grand Total" row inside the box.
//  B  right-hand info block with the colon as a separate piece of text,
//     "PO Ref. No.", "Dated", "Vendor Details" with the name on the next
//     line, description as the FIRST column, price before quantity,
//     "Amount Payable" total.
//  C  landscape, 2 pages, "S.No", "Product Code", MRP column next to the unit
//     cost, "Pack Size", "Page Total" + "Total c/f" / "Total b/f" rows,
//     "Order Total", date as 12.01.2027.
//  D  label-above-value boxes ("Order No.", "Date of Order", "Seller"),
//     quantities in kg with 3 decimals, "Rate/kg", "Quantity (kg)", amount in
//     words line, "Total Value" in the table's last row.
//  E  typewriter layout: every line is ONE piece of text padded with spaces
//     (Courier), "Purchase Order No.:", "Line", "Material Code",
//     "Material Description", "UoM", "Grand Total".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePdf, textWidth } from '../../helpers/makePdf.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- helpers
const inr = (paise, { decimals = true } = {}) => {
  const neg = paise < 0;
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const s = String(rupees);
  const last3 = s.slice(-3);
  const rest = s.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  const grouped = rest ? `${rest},${last3}` : last3;
  return `${neg ? '-' : ''}${grouped}${decimals ? `.${String(abs % 100).padStart(2, '0')}` : ''}`;
};
// quantity (string, may have decimals) x price (paise) -> paise, exact
const lineTotal = (qty, pricePaise) => {
  const [i, f = ''] = qty.replace(/,/g, '').split('.');
  const thousandths = BigInt(i) * 1000n + BigInt((f + '000').slice(0, 3));
  return Number((thousandths * BigInt(pricePaise) + 500n) / 1000n);
};
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const T = (x, y, text, o = {}) => ({ x, y, text, ...o });
const box = (x, y, w, h) => ({ rect: [x, y, w, h] });
const hline = (x1, x2, y) => ({ line: [x1, y, x2, y] });
const vline = (x, y1, y2) => ({ line: [x, y1, x, y2] });

const files = [];
const built = [];
function emit(name, pages, expected) {
  // Self-check: every expected line total is qty x price, and the total adds up.
  for (const l of expected.line_items) {
    const calc = lineTotal(String(l.quantity), l.unit_price_paise);
    if (calc !== l.line_total_paise) throw new Error(`${name}: ${l.sku} ${calc} != ${l.line_total_paise}`);
  }
  if (sum(expected.line_items.map((l) => l.line_total_paise)) !== expected.document_total_paise) throw new Error(`${name}: total`);
  built.push({ name, pages });
  files.push({ file: name, ...expected, expected_flags: [], can_submit_without_fixing: true, extraction_method: 'text_layer' });
}

export function buildLayouts() {
  if (built.length) return { built, files };
// ---------------------------------------------------------------- A
{
  const items = [
    { sku: 'KA-501', description: 'Filter Coffee Powder 500g Pouch', hsn: '090121', quantity: '120', uom: 'Nos', unit_price_paise: 21000 },
    { sku: 'KA-517', description: 'Jaggery Cubes Organic 1kg', wrap: 'carton of 12 packs', hsn: '170114', quantity: '40', uom: 'Box', unit_price_paise: 115000 },
    { sku: 'KA-530', description: 'Cold Pressed Coconut Oil 1L', hsn: '151319', quantity: '75', uom: 'Btl', unit_price_paise: 38950 },
  ].map((l) => ({ ...l, line_total_paise: lineTotal(l.quantity, l.unit_price_paise) }));
  const total = sum(items.map((l) => l.line_total_paise));
  const p = [T(297, 50, 'PURCHASE ORDER', { size: 16, font: 'bold', align: 'center' }), T(297, 66, 'PEP Brands Pvt. Ltd., Bengaluru', { size: 9, align: 'center' })];
  // header grid: 3 rows x 2 cells, label | value inside each cell
  const grid = [
    [['Purchase Order No.', 'PEP/PO/2027/0417'], ['Delivery Date', '21-01-2027']],
    [['Order Date', '07-01-2027'], ['Payment Terms', '45 days']],
    [['Supplier Name', 'Kaveri Agro Foods Pvt Ltd'], ['GSTIN', '29ABCDE1234F1Z5']],
  ];
  grid.forEach((row, r) => {
    const y = 90 + r * 22;
    row.forEach(([label, value], c) => {
      const x = 40 + c * 258;
      p.push(box(x, y, 258, 22), T(x + 6, y + 15, label, { size: 9, font: 'bold' }), T(x + 104, y + 15, value, { size: 9.5 }));
    });
  });
  // boxed table
  const cols = [['Sr.', 40, 30], ['Description', 70, 170], ['HSN', 240, 48], ['Item Code', 288, 62], ['Qty', 350, 40], ['UOM', 390, 36], ['Rate', 426, 62], ['Amount', 488, 69]];
  const top = 180;
  p.push({ rect: [40, top, 517, 20], fill: 0.9 }, box(40, top, 517, 20));
  for (const [name, x, w] of cols) p.push(T(x + w / 2, top + 14, name, { size: 9, font: 'bold', align: 'center' }), vline(x, top, top + 20));
  let y = top + 20;
  items.forEach((l, i) => {
    const h = l.wrap ? 32 : 20;
    const b = y + 14;
    p.push(T(55, b, `${i + 1}`, { size: 9, align: 'center' }), T(74, b, l.description, { size: 9 }), T(264, b, l.hsn, { size: 9, align: 'center' }),
      T(292, b, l.sku, { size: 9 }), T(386, b, l.quantity, { size: 9, align: 'right' }), T(394, b, l.uom, { size: 9 }),
      T(484, b, inr(l.unit_price_paise), { size: 9, align: 'right' }), T(553, b, inr(l.line_total_paise), { size: 9, align: 'right' }));
    if (l.wrap) p.push(T(74, b + 11, l.wrap, { size: 9 }));
    p.push(hline(40, 557, y + h));
    for (const [, x] of cols) p.push(vline(x, y, y + h));
    p.push(vline(557, y, y + h));
    y += h;
  });
  p.push(box(40, y, 517, 20), T(74, y + 14, 'Grand Total', { size: 9.5, font: 'bold' }), T(553, y + 14, inr(total), { size: 9.5, font: 'bold', align: 'right' }));
  p.push(vline(488, y, y + 20), vline(557, top, y + 20));
  p.push(T(40, y + 60, 'Terms: Goods to be delivered to PEP Brands warehouse, Hoskote.', { size: 8.5 }), T(557, y + 110, 'Authorised Signatory', { size: 9, align: 'right' }));
  emit('A_boxed_grid_header_and_table.pdf', [p], {
    po_number: 'PEP/PO/2027/0417', po_date: '2027-01-07', vendor_name: 'Kaveri Agro Foods Pvt Ltd', document_total_paise: total,
    line_items: items.map((l) => ({ sku: l.sku, description: l.wrap ? `${l.description} ${l.wrap}` : l.description, quantity: Number(l.quantity), unit_price_paise: l.unit_price_paise, line_total_paise: l.line_total_paise })),
    note: 'Boxed header grid and table; Sr., HSN and UOM columns; Delivery Date beside the PO number; Grand Total row inside the table box.',
  });
}

// ---------------------------------------------------------------- B
{
  const items = [
    { description: 'Rose Water Toner 100ml', sku: 'SG-1001', unit_price_paise: 8500, quantity: '1,200' },
    { description: 'Aloe Vera Gel 150g', sku: 'SG-1007', unit_price_paise: 6450, quantity: '800' },
    { description: 'Kumkumadi Face Oil 30ml', sku: 'SG-1012', unit_price_paise: 24500, quantity: '150' },
    { description: 'Ubtan Face Pack 100g', sku: 'SG-1020', unit_price_paise: 12900, quantity: '100' },
  ].map((l) => ({ ...l, line_total_paise: lineTotal(l.quantity, l.unit_price_paise) }));
  const total = sum(items.map((l) => l.line_total_paise));
  const p = [
    T(40, 50, 'PEP Brands Pvt. Ltd.', { size: 14, font: 'bold' }), T(40, 64, '3rd Floor, Indiranagar, Bengaluru 560038', { size: 8.5 }),
    T(555, 50, 'PURCHASE ORDER', { size: 14, font: 'bold', align: 'right' }),
  ];
  [['PO Ref. No.', 'PB-26-7781'], ['Dated', '02/02/2027'], ['Expected Delivery', '15/02/2027']].forEach(([l, v], i) => {
    const y = 84 + i * 15;
    p.push(T(420, y, l, { size: 9, align: 'right' }), T(428, y, ':', { size: 9 }), T(436, y, v, { size: 9 }));
  });
  p.push(T(40, 140, 'Vendor Details', { size: 9.5, font: 'bold' }), T(40, 154, 'Shree Ganesh Traders', { size: 9.5 }), T(40, 166, '12 Market Yard, Pune 411037', { size: 8.5 }));
  const top = 200;
  p.push(hline(40, 555, top - 12), T(40, top, 'Item Description', { size: 9, font: 'bold' }), T(230, top, 'SKU Code', { size: 9, font: 'bold' }),
    T(370, top, 'Unit Price', { size: 9, font: 'bold', align: 'right' }), T(450, top, 'Quantity', { size: 9, font: 'bold', align: 'right' }),
    T(555, top, 'Net Amount', { size: 9, font: 'bold', align: 'right' }), hline(40, 555, top + 5));
  items.forEach((l, i) => {
    const y = top + 22 + i * 18;
    p.push(T(40, y, l.description, { size: 9 }), T(230, y, l.sku, { size: 9 }), T(370, y, `Rs. ${inr(l.unit_price_paise)}`, { size: 9, align: 'right' }),
      T(450, y, l.quantity, { size: 9, align: 'right' }), T(555, y, `Rs. ${inr(l.line_total_paise)}`, { size: 9, align: 'right' }));
  });
  const ty = top + 22 + items.length * 18 + 10;
  p.push(hline(40, 555, ty - 10), T(450, ty, 'Amount Payable', { size: 9.5, font: 'bold', align: 'right' }), T(555, ty, `Rs. ${inr(total)}`, { size: 9.5, font: 'bold', align: 'right' }));
  p.push(T(40, ty + 40, 'Please quote the PO Ref. No. on all invoices.', { size: 8.5 }));
  emit('B_right_info_block_description_first.pdf', [p], {
    po_number: 'PB-26-7781', po_date: '2027-02-02', vendor_name: 'Shree Ganesh Traders', document_total_paise: total,
    line_items: items.map((l) => ({ sku: l.sku, description: l.description, quantity: Number(l.quantity.replace(/,/g, '')), unit_price_paise: l.unit_price_paise, line_total_paise: l.line_total_paise })),
    note: 'Right-aligned labels with a separate colon; PO Ref. No. / Dated / Vendor Details; description first, price before quantity; Amount Payable.',
  });
}

// ---------------------------------------------------------------- C
{
  const names = ['Neem Face Wash', 'Tulsi Hand Wash', 'Herbal Shampoo', 'Lemon Body Wash', 'Sandal Soap', 'Aloe Face Gel', 'Hair Oil Amla', 'Lip Balm Kokum', 'Foot Cream', 'Baby Lotion'];
  const items = Array.from({ length: 20 }, (_, i) => {
    const size = ['100ml', '200ml', '75g', '50g'][i % 4];
    const price = 4500 + i * 1375;            // paise
    const qty = String(60 + i * 15);
    return { sku: `HW-${3001 + i}`, description: `${names[i % 10]} ${size}`, pack: `${6 + (i % 3) * 6} x ${size}`, mrp: `${Math.round(price * 1.8 / 100)}.00`, quantity: qty, unit_price_paise: price };
  }).map((l) => ({ ...l, line_total_paise: lineTotal(l.quantity, l.unit_price_paise) }));
  const total = sum(items.map((l) => l.line_total_paise));
  const W = 842;
  const cols = [['S.No', 30, 'center', 45], ['Product Code', 75, 'left'], ['Product Name', 165, 'left'], ['Pack Size', 360, 'left'], ['MRP', 490, 'right'], ['Qty', 560, 'right'], ['Unit Cost', 660, 'right'], ['Line Value', 800, 'right']];
  const header = (p, y) => {
    p.push({ rect: [30, y - 12, 782, 18], fill: 0.88 });
    for (const [name, x, align, cx] of cols) p.push(T(align === 'center' ? cx : x, y, name, { size: 9, font: 'bold', align }));
  };
  const row = (p, y, l, n) => {
    p.push(T(45, y, `${n}`, { size: 9, align: 'center' }), T(75, y, l.sku, { size: 9 }), T(165, y, l.description, { size: 9 }), T(360, y, l.pack, { size: 9 }),
      T(490, y, l.mrp, { size: 9, align: 'right' }), T(560, y, l.quantity, { size: 9, align: 'right' }), T(660, y, inr(l.unit_price_paise), { size: 9, align: 'right' }),
      T(800, y, inr(l.line_total_paise), { size: 9, align: 'right' }));
  };
  const p1 = [
    T(30, 40, 'PURCHASE ORDER', { size: 15, font: 'bold' }), T(812, 40, 'PEP Brands Pvt. Ltd.', { size: 10, align: 'right' }),
    T(30, 70, 'PO Number: PEP-PO-55120', { size: 10 }), T(330, 70, 'PO Date: 12.01.2027', { size: 10 }), T(560, 70, 'Supplier: Himalaya Wellness Co.', { size: 10 }),
  ];
  header(p1, 110);
  const first = items.slice(0, 12);
  first.forEach((l, i) => row(p1, 130 + i * 18, l, i + 1));
  const sub1 = sum(first.map((l) => l.line_total_paise));
  let y = 130 + 12 * 18 + 6;
  p1.push(hline(30, 812, y - 10), T(165, y, 'Page Total', { size: 9, font: 'bold' }), T(800, y, inr(sub1), { size: 9, font: 'bold', align: 'right' }));
  p1.push(T(165, y + 18, 'Total c/f', { size: 9 }), T(800, y + 18, inr(sub1), { size: 9, align: 'right' }));
  p1.push(T(30, 560, 'Continued on next page', { size: 8 }), T(812, 560, 'Page 1 of 2', { size: 8, align: 'right' }));
  const p2 = [T(30, 40, 'PURCHASE ORDER PEP-PO-55120 (contd.)', { size: 11, font: 'bold' })];
  header(p2, 80);
  p2.push(T(165, 100, 'Total b/f', { size: 9 }), T(800, 100, inr(sub1), { size: 9, align: 'right' }));
  items.slice(12).forEach((l, i) => row(p2, 120 + i * 18, l, 13 + i));
  y = 120 + 8 * 18 + 6;
  p2.push(hline(30, 812, y - 10), T(165, y, 'Page Total', { size: 9, font: 'bold' }), T(800, y, inr(sum(items.slice(12).map((l) => l.line_total_paise))), { size: 9, font: 'bold', align: 'right' }));
  p2.push(T(560, y + 24, 'Order Total', { size: 10, font: 'bold' }), T(800, y + 24, inr(total), { size: 10, font: 'bold', align: 'right' }));
  p2.push(T(812, 560, 'Page 2 of 2', { size: 8, align: 'right' }));
  emit('C_landscape_two_pages_mrp_column.pdf', [{ size: [W, 595], items: p1 }, { size: [W, 595], items: p2 }], {
    po_number: 'PEP-PO-55120', po_date: '2027-01-12', vendor_name: 'Himalaya Wellness Co.', document_total_paise: total,
    line_items: items.map((l) => ({ sku: l.sku, description: l.description, quantity: Number(l.quantity), unit_price_paise: l.unit_price_paise, line_total_paise: l.line_total_paise })),
    note: 'Landscape, 2 pages, S.No, MRP column beside Unit Cost, Pack Size, Page Total rows (not items), Total c/f and b/f, Order Total.',
  });
}

// ---------------------------------------------------------------- D
{
  const items = [
    { sku: 'SV-12', description: 'Alphonso Mango Pulp', quantity: '12.500', unit_price_paise: 64000 },
    { sku: 'SV-31', description: 'Sun-dried Tomato Flakes', quantity: '250.000', unit_price_paise: 9200 },
    { sku: 'SV-40', description: 'Kokum Extract Concentrate', quantity: '8.750', unit_price_paise: 148000 },
  ].map((l) => ({ ...l, line_total_paise: lineTotal(l.quantity, l.unit_price_paise) }));
  const total = sum(items.map((l) => l.line_total_paise));
  const p = [T(40, 46, 'PURCHASE ORDER', { size: 15, font: 'bold' })];
  const boxes = [['Order No.', 'SVF/2027/119'], ['Date of Order', '19 Jan 2027'], ['Seller', 'Sahyadri Valley Farms'], ['Delivery By', '31 Jan 2027']];
  const widths = [110, 110, 187, 110];
  let x = 40;
  boxes.forEach(([label, value], i) => {
    p.push(box(x, 64, widths[i], 36), T(x + 5, 76, label, { size: 8, font: 'bold' }), T(x + 5, 93, value, { size: 10 }));
    x += widths[i];
  });
  const top = 130;
  const cols = [['Code', 40, 60, 'left'], ['Particulars', 100, 210, 'left'], ['Quantity (kg)', 310, 90, 'right'], ['Rate/kg', 400, 70, 'right'], ['Value', 470, 87, 'right']];
  p.push(box(40, top, 517, 20));
  for (const [name, cx, w, align] of cols) p.push(T(align === 'right' ? cx + w - 5 : cx + 5, top + 14, name, { size: 9, font: 'bold', align }), vline(cx, top, top + 20));
  let y = top + 20;
  items.forEach((l) => {
    const b = y + 14;
    p.push(T(45, b, l.sku, { size: 9 }), T(105, b, l.description, { size: 9 }), T(395, b, l.quantity, { size: 9, align: 'right' }),
      T(465, b, inr(l.unit_price_paise), { size: 9, align: 'right' }), T(552, b, inr(l.line_total_paise), { size: 9, align: 'right' }), box(40, y, 517, 20));
    for (const [, cx] of cols) p.push(vline(cx, y, y + 20));
    y += 20;
  });
  p.push(box(40, y, 517, 20), T(105, y + 14, 'Total Value', { size: 9.5, font: 'bold' }), T(552, y + 14, inr(total), { size: 9.5, font: 'bold', align: 'right' }));
  p.push(T(40, y + 44, 'Amount in words: Rupees Forty Three Thousand Nine Hundred Fifty Only', { size: 9 }));
  emit('D_label_above_value_boxes_kg_quantities.pdf', [p], {
    po_number: 'SVF/2027/119', po_date: '2027-01-19', vendor_name: 'Sahyadri Valley Farms', document_total_paise: total,
    line_items: items.map((l) => ({ sku: l.sku, description: l.description, quantity: Number(l.quantity), unit_price_paise: l.unit_price_paise, line_total_paise: l.line_total_paise })),
    note: 'Labels above values in boxes (Order No., Date of Order, Seller); kg quantities with 3 decimals; Rate/kg; Total Value row; amount in words.',
  });
}

// ---------------------------------------------------------------- E
{
  const items = [
    { line: '1', sku: 'PK-77', description: 'Kraft Shipper Box 12x8x6', quantity: '1,000', uom: 'Nos', unit_price_paise: 1840 },
    { line: '2', sku: 'PK-81', description: 'Bubble Wrap Roll 1m x 50m', quantity: '40', uom: 'Roll', unit_price_paise: 112500 },
    { line: '3', sku: 'PK-90', description: 'BOPP Tape 48mm Printed', quantity: '600', uom: 'Nos', unit_price_paise: 4275 },
  ].map((l) => ({ ...l, line_total_paise: lineTotal(l.quantity, l.unit_price_paise) }));
  const total = sum(items.map((l) => l.line_total_paise));
  const pad = (s, n, right = false) => (right ? String(s).padStart(n) : String(s).padEnd(n));
  const rowText = (a, b, c, d, e, f, g) => `${pad(a, 6)}${pad(b, 15)}${pad(c, 28)}${pad(d, 7, true)}  ${pad(e, 6)}${pad(f, 10, true)}${pad(g, 13, true)}`;
  const lines = [
    'PEP BRANDS PVT LTD                    PURCHASE ORDER',
    '',
    'Purchase Order No.: CRN/0091          Order Date: 23-02-2027',
    'Vendor: Coastline Packaging LLP',
    '',
    '-'.repeat(85),
    rowText('Line', 'Material Code', 'Material Description', 'Qty', 'UoM', 'Price', 'Total'),
    '-'.repeat(85),
    ...items.map((l) => rowText(l.line, l.sku, l.description, l.quantity, l.uom, inr(l.unit_price_paise), inr(l.line_total_paise))),
    '-'.repeat(85),
    `${' '.repeat(49)}${pad('Grand Total', 23)}${pad(inr(total), 13, true)}`,
    '',
    'Payment: 30 days from invoice. Prices inclusive of freight.',
  ];
  const p = lines.map((text, i) => T(30, 50 + i * 13, text, { size: 8.6, font: 'mono' })).filter((it) => it.text);
  emit('E_typewriter_single_text_lines.pdf', [p], {
    po_number: 'CRN/0091', po_date: '2027-02-23', vendor_name: 'Coastline Packaging LLP', document_total_paise: total,
    line_items: items.map((l) => ({ sku: l.sku, description: l.description, quantity: Number(l.quantity.replace(/,/g, '')), unit_price_paise: l.unit_price_paise, line_total_paise: l.line_total_paise })),
    note: 'Each line is one piece of text padded with spaces (Courier); Line / Material Code / Material Description / UoM columns; Grand Total.',
  });
}

  return { built, files };
}

// Every word as its own piece of text (how some PDF generators write text).
// Typewriter (mono) lines are left as they are.
export function wordPerItem(pages) {
  return pages.map((pg) => {
    const { size, items } = Array.isArray(pg) ? { size: undefined, items: pg } : pg;
    const out = [];
    for (const it of items) {
      if (!it.text || it.font === 'mono') { out.push(it); continue; }
      const sz = it.size ?? 10;
      const font = it.font ?? 'regular';
      const w = textWidth(it.text, sz, font);
      let x = it.align === 'right' ? it.x - w : it.align === 'center' ? it.x - w / 2 : it.x;
      for (const word of it.text.split(' ')) {
        out.push({ ...it, x, text: word, align: 'left' });
        x += textWidth(`${word} `, sz, font);
      }
    }
    return size ? { size, items: out } : out;
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { built: list, files: expected } = buildLayouts();
  for (const { name, pages } of list) fs.writeFileSync(path.join(here, name), makePdf(pages));
  fs.writeFileSync(path.join(here, 'expected.json'), `${JSON.stringify(expected, null, 2)}\n`);
  console.log(expected.map((f) => `${f.file}: ${f.line_items.length} lines, total ${inr(f.document_total_paise)}`).join('\n'));
}
