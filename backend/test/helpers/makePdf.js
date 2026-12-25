// Builds a small, valid PDF for tests.
// pages: an array of pages; a page is an array of items, or
//   { size: [w, h], items: [...] } (default A4 portrait 595 x 842).
// Items (y measured from the TOP of the page):
//   { x, y, text, size?, font?: 'regular' | 'bold' | 'mono', align?: 'left' | 'right' | 'center' }
//     (for right/center, x is the right edge / centre)
//   { line: [x1, y1, x2, y2] }        a ruled line (e.g. table borders)
//   { rect: [x, y, w, h], fill? }     a box (fill: grey level 0..1)
const esc = (s) => String(s).replace(/[\\()]/g, (c) => `\\${c}`);

// Helvetica widths (1/1000 em) for ASCII 32..126, from the standard AFM.
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
export function textWidth(text, size = 10, font = 'regular') {
  if (font === 'mono') return String(text).length * 0.6 * size;
  let w = 0;
  for (const ch of String(text)) w += HELV[ch.charCodeAt(0) - 32] ?? 556;
  return (w / 1000) * size * (font === 'bold' ? 1.06 : 1);
}

const FONTS = { regular: 'F1', bold: 'F2', mono: 'F3' };

export function makePdf(pages) {
  const objects = [];
  const add = (body) => { objects.push(body); return objects.length; };
  const catalog = add(null);
  const pagesObj = add(null);
  const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const f3 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
  const kids = [];
  for (const pg of pages) {
    const { size: [W, H] = [595, 842], items } = Array.isArray(pg) ? { items: pg } : pg;
    const ops = items.map((it) => {
      if (it.line) { const [x1, y1, x2, y2] = it.line; return `0.5 w ${x1} ${H - y1} m ${x2} ${H - y2} l S`; }
      if (it.rect) {
        const [x, y, w, h] = it.rect;
        return it.fill !== undefined ? `${it.fill} g ${x} ${H - y - h} ${w} ${h} re f 0 g` : `0.5 w ${x} ${H - y - h} ${w} ${h} re S`;
      }
      const { x, y, text, size = 10, font = 'regular', align = 'left' } = it;
      const w = textWidth(text, size, font);
      const left = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
      return `BT /${FONTS[font]} ${size} Tf ${left.toFixed(2)} ${H - y} Td (${esc(text)}) Tj ET`;
    }).join('\n');
    const content = add(`<< /Length ${Buffer.byteLength(ops, 'latin1')} >>\nstream\n${ops}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Contents ${content} 0 R /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R /F3 ${f3} 0 R >> >> >>`));
  }
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objects[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => { const at = Buffer.byteLength(out, 'latin1'); out += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// A simple PO laid out like a typical digital PO.
export function samplePoPdf({ number = 'PO-T-1', date = '15-11-2026', vendor = 'Acme Supplies', total = 'Rs. 1,000.00', rows = [['A-1', 'Widget', '10', 'Rs. 100.00', 'Rs. 1,000.00']] } = {}) {
  const page = [
    { x: 40, y: 40, text: 'PURCHASE ORDER', size: 14 },
    { x: 40, y: 80, text: `PO Number : ${number}` },
    { x: 330, y: 80, text: `PO Date : ${date}` },
    { x: 40, y: 100, text: `Vendor : ${vendor}` },
    { x: 40, y: 140, text: 'SKU' }, { x: 120, y: 140, text: 'Description' }, { x: 340, y: 140, text: 'Qty' },
    { x: 400, y: 140, text: 'Unit Price' }, { x: 500, y: 140, text: 'Amount' },
  ];
  rows.forEach(([sku, desc, qty, price, amount], i) => {
    const y = 162 + i * 20;
    page.push({ x: 40, y, text: sku }, { x: 120, y, text: desc }, { x: 340, y, text: qty }, { x: 400, y, text: price }, { x: 500, y, text: amount });
  });
  page.push({ x: 400, y: 182 + rows.length * 20, text: `PO Total : ${total}` });
  return makePdf([page]);
}
