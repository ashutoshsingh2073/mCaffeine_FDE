// Turns Tesseract's result for one page into the same word list the text
// layer produces, so both ways of reading share one parser (parsePo.js).
//
// Tesseract works in pixels of the cleaned-up image; words are converted back
// to PDF points (1/72 inch) so the parser's spacing rules mean the same thing
// for both. Each word keeps Tesseract's confidence (0-100) as `conf`; the
// parser carries it through to every value it builds.
//
//   wordsFromOcr(blocks, { page, scale, offsetX, offsetY }) -> words[]
//   words: { text, page, x0, x1, top, bottom, h, conf }

const MIN_CONF_PUNCTUATION = 30; // a lone "|" or "." this unsure is a table line or a speck
const MIN_CONF_TINY = 10;        // so is a 1-2 character "word" Tesseract has no confidence in
const MIN_BOX_HEIGHT_PX = 3;     // text at 150+ dpi is never this flat

export function wordsFromOcr(blocks, { page, scale = 1, offsetX = 0, offsetY = 0 }) {
  const words = [];
  for (const block of blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        const rowHeight = Number(line.rowAttributes?.rowHeight) || 0;
        const base = line.baseline;
        const hasBaseline = base && (base.x1 !== base.x0 || base.y1 !== base.y0) && (base.y0 > 0 || base.y1 > 0);
        for (const w of line.words ?? []) {
          const text = String(w.text ?? '').trim();
          if (!text) continue;
          const conf = Math.max(0, Math.min(100, Math.round(Number(w.confidence) || 0)));
          if (!/[\p{L}\p{N}]/u.test(text) && conf < MIN_CONF_PUNCTUATION) continue;
          if (/^[|¦‖]+$/.test(text)) continue; // a table border, never a value
          if (text.length <= 2 && conf < MIN_CONF_TINY) continue;
          const { x0, y0, x1, y1 } = w.bbox;
          if (y1 - y0 < MIN_BOX_HEIGHT_PX) continue; // a speck, not text
          const boxHeight = Math.max(1, y1 - y0);
          // The text sits on the line's baseline (like a PDF's text layer), so
          // a "g" or "y" doesn't push a word below its neighbours.
          let baseline = y1;
          if (hasBaseline) {
            const cx = (x0 + x1) / 2;
            const t = base.x1 !== base.x0 ? (cx - base.x0) / (base.x1 - base.x0) : 0;
            const b = base.y0 + t * (base.y1 - base.y0);
            if (Math.abs(b - y1) <= boxHeight) baseline = b; // ignore a baseline that is clearly off
          }
          // Font size: Tesseract's row height is close to it; fall back on the box.
          const h = rowHeight > boxHeight * 0.8 && rowHeight < boxHeight * 3 ? rowHeight : boxHeight * 1.3;
          const bottom = (baseline + offsetY) / scale;
          words.push({
            text,
            page,
            x0: (x0 + offsetX) / scale,
            x1: (x1 + offsetX) / scale,
            top: bottom - h / scale,
            bottom,
            h: h / scale,
            conf,
          });
        }
      }
    }
  }
  return words;
}
