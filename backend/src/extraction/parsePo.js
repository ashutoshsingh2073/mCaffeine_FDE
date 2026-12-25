// Step 2 of reading a PO: turn positioned words into PO details.
//
// Pure logic, no PDF code: the input is the word list from textLayer.js (and,
// in Part 2, from OCR), so both ways of reading a PDF share this one parser.
//
// Principles (from the brief):
//  - Word order in the file means nothing; only positions do. Words are
//    grouped into lines by their vertical position and into phrases by the
//    horizontal gaps between them. Table cells are matched to columns by x.
//  - Values are returned exactly as printed ("Rs. 1,73,500.00", "-50"). Nothing
//    is corrected and nothing is calculated from other fields: a value that
//    isn't found stays empty and is listed in `missing`.
//  - Validation is NOT done here. The caller runs the shared poChecks on the
//    result, exactly like for a hand-typed PO.
//
// Output: { readable, reason, fields: { po_number, po_date, vendor_name, total,
//           line_items: [{ sku, description, quantity, unit_price, line_total }] },
//           missing: ['po_date', 'line_items[1].quantity', ...],
//           confidence: null, or for OCR words (which carry `conf`) the lowest
//             word confidence of every value: { po_number: 91, ...,
//             line_items: [{ sku: 88, quantity: 96, ... }] } }

// ---------------------------------------------------------------- lines

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// Words -> lines (per page, top to bottom) -> phrases (left to right).
export function buildLines(words) {
  const lines = [];
  const sorted = words
    .filter((w) => w && typeof w.text === 'string' && w.text.trim())
    .sort((a, b) => a.page - b.page || a.bottom - b.bottom || a.x0 - b.x0);

  let current = null;
  for (const w of sorted) {
    const tolerance = Math.max(2, 0.45 * Math.min(w.h, current?.h ?? w.h));
    if (current && current.page === w.page && Math.abs(w.bottom - current.bottom) <= tolerance) {
      current.words.push(w);
      current.bottom = (current.bottom * (current.words.length - 1) + w.bottom) / current.words.length;
    } else {
      current = { page: w.page, bottom: w.bottom, h: w.h, words: [w] };
      lines.push(current);
    }
  }

  for (const line of lines) {
    line.words.sort((a, b) => a.x0 - b.x0);
    line.h = median(line.words.map((w) => w.h)) || 10;
    line.top = Math.min(...line.words.map((w) => w.top));
    // A new phrase starts at a gap wider than a normal space. Words from one
    // piece of PDF text (same group) stay together when a single space
    // separates them; a run of 2+ spaces is a column gap (padded text).
    const gapLimit = 0.9 * line.h;
    line.phrases = [];
    let phrase = null;
    for (const w of line.words) {
      const sameGroup = phrase && w.group !== undefined && w.group === phrase.lastGroup;
      const joins = sameGroup ? (w.spaceBefore ?? 1) <= 1 : w.x0 - phrase?.x1 <= gapLimit;
      if (phrase && joins) {
        phrase.words.push(w);
        phrase.x1 = Math.max(phrase.x1, w.x1);
        phrase.lastGroup = w.group;
      } else {
        phrase = { x0: w.x0, x1: w.x1, words: [w], lastGroup: w.group };
        line.phrases.push(phrase);
      }
    }
    for (const p of line.phrases) {
      p.text = p.words.map((w) => w.text).join(' ');
      delete p.lastGroup;
    }
    line.text = line.phrases.map((p) => p.text).join(' ');

    // Table cells are split more finely than phrases: a new piece of text
    // that starts more than half a character-height away is a new cell
    // ("120" and "Nos" in neighbouring boxed cells), while words a normal
    // space apart (or one piece of text with single spaces) stay together.
    // OCR words have no "piece of text" to go by, and in a typewriter font a
    // normal space is a whole character wide, so for them the gap also
    // scales with the line's character width.
    const charWidths = line.words.filter((w) => w.group === undefined && w.text.length >= 3).map((w) => (w.x1 - w.x0) / w.text.length);
    const cellGap = Math.max(0.5 * line.h, charWidths.length >= 3 ? 1.5 * median(charWidths) : 0);
    line.pieces = [];
    let piece = null;
    for (const w of line.words) {
      const sameGroup = piece && w.group !== undefined && w.group === piece.lastGroup;
      const joins = sameGroup ? (w.spaceBefore ?? 1) <= 1 : w.x0 - piece?.x1 <= cellGap;
      if (piece && joins) {
        piece.words.push(w);
        piece.x1 = Math.max(piece.x1, w.x1);
        piece.lastGroup = w.group;
      } else {
        piece = { x0: w.x0, x1: w.x1, words: [w], lastGroup: w.group };
        line.pieces.push(piece);
      }
    }
    for (const p of line.pieces) {
      p.text = p.words.map((w) => w.text).join(' ');
      delete p.lastGroup;
    }
  }
  return lines;
}

// ---------------------------------------------------------------- labels

// A label at the start of a phrase. `generic` labels are only used when no
// specific one is found (e.g. plain "Date" vs "PO Date").
const PO = String.raw`(?:purchase\s+order|p\s*\.?\s*o\s*\.?|order)`;
const LABELS = {
  // PO Number, PO No., P.O. #, Order No., Purchase Order No., PO Ref. No.
  po_number: [{ re: new RegExp(String.raw`^${PO}\s*(?:ref(?:erence)?\.?\s*)?(?:number|num\.?|no\.?|#)(?![a-z])\s*#?`, 'i') }],
  // PO Date, Order Date, Date of Order; plain "Date"/"Dated" only as a fallback.
  // Delivery/Due/Ship dates never match (the label must start with these words).
  po_date: [
    { re: new RegExp(String.raw`^(?:${PO}\s*date|date\s+of\s+(?:order|po|issue)|issue\s+date)(?![a-z])`, 'i') },
    { re: /^dated?(?![a-z])/i, generic: true },
  ],
  // Vendor, Supplier, Seller, Party (+ Name / Details)
  vendor_name: [{ re: /^(?:vendor|supplier|seller|party)(?:\s+(?:name|details))?(?![a-z])/i }],
  // Grand Total, PO/Order Total, Total Amount/Value, Net Total, Amount Payable, Amount Due
  total: [
    { re: new RegExp(String.raw`^(?:grand\s+total|${PO}\s*total|total\s+(?:amount|value|payable|due)|net\s+(?:total|amount|payable)|(?:amount|net|total)\s+(?:payable|due))(?![a-z])`, 'i') },
    { re: /^total(?![a-z])/i, generic: true },
  ],
};
const SEPARATOR = /^\s*[:\-–—]\s*/;

// Is this phrase a label? Returns { field, generic, value, colon } or null.
// "Vendor Code: V1" is not the Vendor label: after the label there must be a
// separator, nothing, or the value directly after a "#".
function matchLabel(text) {
  for (const [field, defs] of Object.entries(LABELS)) {
    for (const def of defs) {
      const m = text.match(def.re);
      if (!m) continue;
      let rest = text.slice(m[0].length);
      // "PO Number :" (a separator) means the value, if any, is on this line.
      // A "#" is part of the label's name ("P.O. #"), not a separator.
      const colon = SEPARATOR.test(rest);
      if (rest.trim() && !SEPARATOR.test(rest) && !/#\s*$/.test(m[0])) continue;
      rest = rest.replace(SEPARATOR, '').trim();
      return { field, generic: !!def.generic, value: rest, colon };
    }
  }
  return null;
}

const isLabelText = (text) => !!matchLabel(text);

// Plausibility checks used only when a value is looked for *below* a label,
// so an unrelated phrase isn't picked up. Values found next to a label are
// taken as printed, whatever they are.
const PLAUSIBLE_BELOW = {
  po_number: (t) => /\d/.test(t),
  po_date: (t) => /\d/.test(t),
  vendor_name: (t) => /[a-z]/i.test(t),
  total: (t) => /\d/.test(t),
};

const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

// The words of a phrase that make up its last `chars` characters (the value
// after an inline label: "PO Number : PO-77" -> the words of "PO-77").
function suffixWords(phrase, chars) {
  const out = [];
  let length = -1;
  for (let i = phrase.words.length - 1; i >= 0 && length < chars; i--) {
    out.unshift(phrase.words[i]);
    length += phrase.words[i].text.length + 1;
  }
  return out;
}

const isSeparatorWord = (w) => /^[:\-–—]+$/.test(w.text);
const valueOf = (text, words) => ({ text, words: words.filter((w) => !isSeparatorWord(w)) });
const NONE = { text: '', words: [] };

// Returns { text, words }: the value as printed and the words it came from.
function valueFor(label, phrase, line, lines, lineIndex, excluded) {
  if (label.value) return valueOf(label.value, suffixWords(phrase, label.value.length));
  // Right of the label, on the same line. After "Label :" that is the value
  // as printed. Without a separator the neighbour might be another heading
  // ("Order Date   Delivery Date"), so it must look like this field's value.
  const toRight = line.phrases.filter((p) => p.x0 >= phrase.x1 - 1 && p !== phrase);
  let colon = label.colon;
  let right = toRight[0];
  let rightText = right?.text ?? '';
  // "Label   :   value" with the colon printed as its own piece of text,
  // either alone or glued to the value (": 02/02/2027").
  if (right && SEPARATOR.test(rightText)) {
    colon = true;
    rightText = rightText.replace(SEPARATOR, '').trim();
    if (!rightText) { right = toRight[1]; rightText = right?.text ?? ''; }
  }
  if (colon) {
    if (rightText && !isLabelText(rightText)) return valueOf(rightText, right.words);
    return NONE; // "Label:" with nothing after it: blank on the document
  }
  const below = phraseBelow(phrase, line, lines, lineIndex, excluded);
  const belowValue = below && !isLabelText(below.text) && PLAUSIBLE_BELOW[label.field](below.text) ? valueOf(below.text, below.words) : NONE;
  if (right && !isLabelText(right.text) && PLAUSIBLE_BELOW[label.field](right.text)) {
    // A row of headings with their values underneath ("Seller   Delivery By"
    // over "Sahyadri Valley Farms   31 Jan 2027"): if this label has a value
    // below it and the neighbour also has something below it, the neighbour
    // is another heading, not this label's value.
    if (belowValue.text && phraseBelow(right, line, lines, lineIndex, excluded)) return belowValue;
    return valueOf(right.text, right.words);
  }
  return belowValue; // label above its value (e.g. "P.O. #" with the number below)
}

// The phrase directly under `phrase` (overlapping it horizontally) on the next
// line(s), within a couple of line heights; null if none.
function phraseBelow(phrase, line, lines, lineIndex, excluded) {
  for (let j = lineIndex + 1; j < lines.length; j++) {
    const next = lines[j];
    if (next.page !== line.page || excluded.has(next)) return null;
    if (next.top - line.bottom > 2.5 * line.h) return null;
    const hit = next.phrases
      .map((p) => ({ p, o: overlap(p.x0, p.x1, phrase.x0, Math.max(phrase.x1, phrase.x0 + 20)) }))
      .filter(({ o }) => o > 0)
      .sort((a, b) => b.o - a.o)[0];
    if (hit) return hit.p;
  }
  return null;
}

// ---------------------------------------------------------------- table

// Column headers are recognised by keywords, so "SKU Code", "Unit Cost",
// "Rate/kg", "Net Amount" or "Material Description" work without listing every
// wording. Order matters: "Total Price" is a line total, "Product Code" a SKU.
// Columns we don't use (HSN, UOM, MRP, GST %, Pack Size...) are kept as
// "ignore" columns so their values can't leak into a neighbouring column.
const IGNORED_HEADER = /\b(?:hsn|sac|uom|unit of measure|mrp|gst|cgst|sgst|igst|tax|vat|disc|discount|batch|pack|packing|size|weight|wt|mfg|exp|expiry|remarks?)\b|%/;
function classifyHeader(text) {
  const n = normHeader(text);
  if (!n) return null;
  if (/^(?:sr|s|sl|serial|line)(?: no| num| number)?$|^no$|^#$/.test(n)) return 'sr';
  if (IGNORED_HEADER.test(n)) return 'ignore';
  if (/\b(?:qty|quantity|qnty)\b/.test(n)) return 'quantity';
  if (/\b(?:amount|value|total)\b/.test(n)) return 'line_total';
  if (/\b(?:rate|price|cost)\b/.test(n)) return 'unit_price';
  if (/\b(?:sku|code|part no|part number|article|item no|item number|cat no)\b/.test(n)) return 'sku';
  if (/\b(?:description|particulars|item|items|product|details|goods|name|material)\b/.test(n)) return 'description';
  return 'ignore';
}

const normHeader = (t) => t.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[.:]/g, ' ').replace(/\s+/g, ' ').trim();

function headerColumns(line) {
  const cols = [];
  for (const p of line.pieces) {
    let kind = classifyHeader(p.text);
    if (!kind) continue;
    if (kind !== 'ignore' && cols.some((c) => c.kind === kind)) kind = 'ignore'; // a second "Amount"-like column
    cols.push({ kind, x0: p.x0, x1: p.x1 });
  }
  const kinds = new Set(cols.map((c) => c.kind));
  const ok = kinds.has('quantity') && (kinds.has('unit_price') || kinds.has('line_total'))
    && (kinds.has('description') || kinds.has('sku'));
  return ok ? cols.sort((a, b) => a.x0 - b.x0) : null;
}

// Which column does a cell phrase belong to? The column whose header it
// overlaps most; if it overlaps none, the nearest one.
function columnFor(phrase, cols) {
  let best = null;
  let bestScore = -Infinity;
  for (const c of cols) {
    const o = overlap(phrase.x0, phrase.x1, c.x0, c.x1);
    const distance = o > 0 ? 0 : Math.min(Math.abs(phrase.x0 - c.x1), Math.abs(c.x0 - phrase.x1));
    const score = o > 0 ? o : -distance;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best?.kind;
}

const FORWARD_RE = /\b(?:brought|carried|b\/f|c\/f)\s*(?:forward|fwd|over|\b)|^\s*(?:b\/f|c\/f)\b/i;
const CARRIED_RE = /\b(?:carried\s*(?:forward|fwd|over)|c\/f)\b/i;
// A line starting with a PO total label (or Sub Total) ends the table.
const TOTAL_LINE_RE = new RegExp(String.raw`^(?:sub\s*-?\s*total|${LABELS.total.map((d) => d.re.source.replace(/^\^/, '')).join('|')})`, 'i');
// Rows that summarise instead of listing an item (no SKU, no quantity).
const SUMMARY_RE = /\b(?:sub\s*-?\s*total|page\s+total|total|balance|round(?:ing)?\s*off|discount|freight|shipping|cgst|sgst|igst|gst|tax|vat)\b/i;
const RULE_RE = /^[\s\-_=~.*·•|]+$/; // a line drawn with characters ("-----")

function readTable(lines) {
  const items = [];
  const itemWords = []; // the words behind every cell, for confidence
  const tableLines = new Set();
  let columns = null;   // columns in use (carried over to the next page)
  let ended = false;    // a total line closed the table...
  let endLines = [];    // ...with these lines

  const pages = [...new Set(lines.map((l) => l.page))];
  for (const page of pages) {
    const pageLines = lines.filter((l) => l.page === page);
    let start = pageLines.findIndex((l) => headerColumns(l));
    if (ended) {
      // ...unless a later page repeats the table header: then that total was
      // a page total or a carry-forward line ("Total c/f", even misread).
      if (start < 0) break;
      for (const l of endLines) tableLines.add(l);
      ended = false;
      endLines = [];
    }
    if (start >= 0) {
      columns = headerColumns(pageLines[start]);
      tableLines.add(pageLines[start]);
      start += 1;
    } else if (columns && items.length) {
      start = 0; // table continues on a page without a repeated header
    } else {
      continue;
    }

    let current = null;      // the item being built
    let lastLine = null;     // the last line that belonged to the table
    const itemsBefore = items.length;
    for (let i = start; i < pageLines.length; i++) {
      const line = pageLines[i];
      if (lastLine && line.top - lastLine.bottom > 3.5 * Math.max(line.h, lastLine.h)) break; // big gap: table region is over
      if (headerColumns(line)) { columns = headerColumns(line); tableLines.add(line); lastLine = line; continue; }
      if (RULE_RE.test(line.text)) { tableLines.add(line); continue; }
      if (FORWARD_RE.test(line.text)) {
        tableLines.add(line);
        lastLine = line;
        if (CARRIED_RE.test(line.text)) break; // rest of this page is footer
        continue;
      }
      if (TOTAL_LINE_RE.test(line.phrases[0]?.text ?? '') || line.phrases.some((p) => /^(?:sub\s*-?\s*total|grand\s+total)/i.test(p.text))) {
        // On a continuation page, a total above this page's first item is the
        // amount brought forward (even when "b/f" is misread), not the end.
        if (itemsBefore > 0 && items.length === itemsBefore) {
          tableLines.add(line);
          lastLine = line;
          continue;
        }
        ended = true;
        endLines.push(line);
        break;
      }

      const cells = {};
      const cellWords = {};
      for (const p of line.pieces) {
        const kind = columnFor(p, columns);
        cells[kind] = cells[kind] ? `${cells[kind]} ${p.text}` : p.text;
        (cellWords[kind] ??= []).push(...p.words);
      }
      delete cells.ignore;
      const numericCell = ['quantity', 'unit_price', 'line_total'].some((k) => /\d/.test(cells[k] ?? ''));
      const startsRow = !!cells.sku || numericCell || (cells.sr && /^\d+\.?$/.test(cells.sr));
      const onlyDescription = Object.keys(cells).length > 0 && Object.keys(cells).every((k) => k === 'description');

      if (startsRow && Object.keys(cells).every((k) => k === 'sr')) {
        continue; // a lone row number with nothing else (often a speck read by OCR): not an item
      } else if (startsRow && !cells.sku && !cells.quantity && SUMMARY_RE.test(cells.description ?? line.text)) {
        // "Page Total", "Sub Total", "GST 18%"...: not an item, and nothing after it continues an item.
        current = null;
        tableLines.add(line);
        lastLine = line;
      } else if (startsRow) {
        current = {
          sku: cells.sku ?? '',
          description: cells.description ?? '',
          quantity: cells.quantity ?? '',
          unit_price: cells.unit_price ?? '',
          line_total: cells.line_total ?? '',
        };
        items.push(current);
        itemWords.push(Object.fromEntries(LINE_FIELDS.map((f) => [f, cellWords[f] ?? []])));
        tableLines.add(line);
        lastLine = line;
      } else if (onlyDescription && current && line.top - lastLine.bottom <= 1.2 * line.h) {
        // A wrapped description: part of the item above, not a new item.
        current.description = current.description ? `${current.description} ${cells.description}` : cells.description;
        itemWords[itemWords.length - 1].description.push(...cellWords.description);
        tableLines.add(line);
        lastLine = line;
      } else {
        break; // text that isn't part of the table (notes, signatures, footers)
      }
    }
  }
  return { items, itemWords, tableLines, found: columns !== null };
}

// ---------------------------------------------------------------- readability

// Does this text read like a document at all? Garbled text layers (fonts with
// scrambled character maps) produce tokens like `8lm2(7` or `lE$`. We measure
// what share of the text is made of ordinary words, numbers, amounts, dates
// and codes, by characters (not by counting words).
function plausibleToken(raw) {
  const t = raw.replace(/^[("'“‘[]+|[)"'”’\],.;:!?]+$/g, '');
  if (!t) return true;
  if (/^[_\-–—.:#/&*@=]+$/.test(t)) return true;                               // rules, separators
  if (/^(?:₹|rs\.?|inr)?-?[₹]?[\d.,/:-]*\d[\d.,/:-]*%?(?:\/-)?$/i.test(t)) return true; // numbers, money, dates
  if (/^(?:₹|rs\.?|inr|-₹)$/i.test(t)) return true;
  if (/^[a-z][a-z'’&-]*$/i.test(t)) return t.length <= 3 || /[aeiouy]/i.test(t);  // words
  if (/^[a-z0-9]+(?:[-/.][a-z0-9]+)*$/i.test(t) && /\d/.test(t) && /[a-z]/i.test(t)) return true; // codes: HY-501, 200ml
  return false;
}

export function textQuality(words) {
  let good = 0;
  let total = 0;
  for (const w of words) {
    const len = w.text.length;
    total += len;
    if (plausibleToken(w.text)) good += len;
  }
  return { ratio: total ? good / total : 0, characters: total, tokens: words.length };
}

// ---------------------------------------------------------------- main

const FIELDS = ['po_number', 'po_date', 'vendor_name', 'total'];
const LINE_FIELDS = ['sku', 'description', 'quantity', 'unit_price', 'line_total'];
const MIN_QUALITY = 0.8;
const MIN_TOKENS = 5;

const empty = () => ({ po_number: '', po_date: '', vendor_name: '', total: '', line_items: [] });

export function parsePo(words) {
  const list = Array.isArray(words) ? words : [];
  const quality = textQuality(list);
  const unreadable = (reason) => ({
    readable: false, reason, quality, fields: empty(), missing: [...FIELDS, 'line_items'], confidence: null,
  });

  if (quality.tokens < MIN_TOKENS) return unreadable('no_text');
  if (quality.ratio < MIN_QUALITY) return unreadable('garbled');

  const lines = buildLines(list);
  const table = readTable(lines);

  // Header fields: search every line outside the table.
  const found = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (table.tableLines.has(line)) continue;
    for (const phrase of line.phrases) {
      const label = matchLabel(phrase.text);
      if (!label) continue;
      const value = valueFor(label, phrase, line, lines, i, table.tableLines);
      (found[label.field] ??= []).push({ ...label, value: value.text.replace(/\s+/g, ' ').trim(), words: value.words });
    }
  }

  const pick = (field) => {
    const all = found[field] ?? [];
    const specific = all.filter((c) => !c.generic);
    const pool = specific.length ? specific : all;
    // The total is the last one printed (after the table); the rest are the first.
    const ordered = field === 'total' ? [...pool].reverse() : pool;
    return ordered.find((c) => c.value) ?? { value: '', words: [] };
  };

  // A PO must have at least one recognisable landmark, otherwise this is
  // some other document (or text we can't make sense of).
  const anchors = table.found || FIELDS.some((f) => (found[f] ?? []).length);
  if (!anchors) return unreadable('not_a_po');

  const picked = Object.fromEntries(FIELDS.map((f) => [f, pick(f)]));
  const fields = {
    po_number: picked.po_number.value,
    po_date: picked.po_date.value,
    vendor_name: picked.vendor_name.value,
    total: picked.total.value,
    line_items: table.items,
  };

  const missing = FIELDS.filter((f) => !fields[f]);
  if (!fields.line_items.length) missing.push('line_items');
  fields.line_items.forEach((item, i) => {
    for (const f of LINE_FIELDS) if (!item[f]) missing.push(`line_items[${i}].${f}`);
  });

  // OCR words carry a confidence; a value is as sure as its least sure word.
  const withConf = list.some((w) => typeof w.conf === 'number');
  const lowest = (ws) => (ws.length && ws.every((w) => typeof w.conf === 'number') ? Math.min(...ws.map((w) => w.conf)) : null);
  const confidence = withConf ? {
    ...Object.fromEntries(FIELDS.map((f) => [f, lowest(picked[f].words)])),
    line_items: table.itemWords.map((cells) => Object.fromEntries(LINE_FIELDS.map((f) => [f, lowest(cells[f])]))),
  } : null;

  return { readable: true, reason: null, quality, fields, missing, confidence };
}
