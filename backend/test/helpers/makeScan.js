// Turns a digital PDF into a "scanned" one for OCR tests: every page is
// rendered to an image, roughened like a real scan or phone photo, and saved
// as a PDF that contains only JPEG images (no text layer).
//
//   await makeScan(pdfBuffer, { dpi, angle, faint, noise, light, photo, quality, seed })
//     dpi      resolution of the "scanner" (default 200)
//     angle    tilt in degrees (default 0)
//     faint    0..1, how washed-out the ink is (default 0)
//     noise    0..1, grain (default 0)
//     light    0..1, uneven lighting from one side (default 0)
//     photo    true: the page is photographed on a dark table, smaller than the frame
//     quality  JPEG quality 0..100 (default 75)
//     seed     for the grain, so every run is the same
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createCanvas } = require('@napi-rs/canvas');

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

async function renderPage(page, dpi) {
  const viewport = page.getViewport({ scale: dpi / 72 });
  const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  return canvas;
}

function roughen(src, { angle = 0, faint = 0, noise = 0, light = 0, photo = false, seed = 1 }) {
  const W = src.width;
  const H = src.height;
  const out = createCanvas(W, H);
  const ctx = out.getContext('2d');
  // The surface under the paper (a dark table for photos, white for scanners).
  ctx.fillStyle = photo ? '#4a3b2c' : '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.translate(W / 2, H / 2);
  ctx.rotate((angle * Math.PI) / 180);
  const s = photo ? 0.86 : 1;
  ctx.scale(s, s);
  // Paper slightly off-white for photos.
  if (photo) { ctx.fillStyle = '#ecebe4'; ctx.fillRect(-W / 2, -H / 2, W, H); ctx.globalCompositeOperation = 'multiply'; }
  ctx.drawImage(src, -W / 2, -H / 2);
  ctx.restore();

  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const rand = rng(seed);
  for (let y = 0; y < H; y++) {
    const shade = 1 - light * 0.45 * (y / H);           // darker towards the bottom
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const side = 1 - light * 0.25 * (x / W);           // and towards one side
      const grain = noise ? (rand() - 0.5) * 70 * noise : 0;
      for (let c = 0; c < 3; c++) {
        let v = d[i + c];
        v = 255 - (255 - v) * (1 - faint * 0.65);          // washed-out ink
        v = v * shade * side + grain;
        d[i + c] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

// A PDF whose pages are JPEG images, page size in points from the image and dpi.
function imagePdf(images) {
  const parts = [];
  const offsets = [];
  let length = 0;
  const push = (chunk) => {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'latin1');
    parts.push(b);
    length += b.length;
  };
  const object = (n, body) => { offsets[n] = length; push(`${n} 0 obj\n`); for (const b of [].concat(body)) push(b); push('\nendobj\n'); };
  push('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const pageIds = images.map((_, i) => 3 + i * 3);
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${images.length} >>`);
  images.forEach((im, i) => {
    const pid = pageIds[i];
    const w = (im.width * 72) / im.dpi;
    const h = (im.height * 72) / im.dpi;
    const content = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} 0 0 cm /Im0 Do Q`;
    object(pid, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w.toFixed(2)} ${h.toFixed(2)}] /Resources << /XObject << /Im0 ${pid + 2} 0 R >> >> /Contents ${pid + 1} 0 R >>`);
    object(pid + 1, [`<< /Length ${content.length} >>\nstream\n`, content, '\nendstream']);
    object(pid + 2, [`<< /Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${im.jpeg.length} >>\nstream\n`, im.jpeg, '\nendstream']);
  });
  const xref = length;
  const count = 3 + images.length * 3;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let n = 1; n < count; n++) push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

export async function makeScan(pdfBuffer, opts = {}) {
  const { dpi = 200, quality = 75 } = opts;
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(pdfBuffer), isEvalSupported: false, verbosity: 0 }).promise;
  const images = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const rendered = await renderPage(page, dpi);
    const rough = roughen(rendered, { ...opts, seed: (opts.seed ?? 1) + p });
    images.push({ width: rough.width, height: rough.height, dpi, jpeg: await rough.encode('jpeg', quality) });
    page.cleanup();
  }
  await doc.destroy();
  return imagePdf(images);
}
