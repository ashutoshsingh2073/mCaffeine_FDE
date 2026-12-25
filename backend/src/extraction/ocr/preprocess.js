// Image clean-up before OCR. Pure functions on an 8-bit grayscale buffer
// (one byte per pixel, row by row), so they can be unit-tested without any
// PDF or OCR code. Nothing here reads text; it only makes text easier to read
// for phone photos (uneven light, a dark table or floor around the paper),
// faint scans and slightly tilted pages.
//
//   prepareForOcr(gray, width, height) ->
//     { gray, width, height, angle, crop: { x, y } }
//
// Steps:
//   1. Estimate the paper brightness in 32 px blocks and divide by it, so
//      shadows and grey paper become white and faint ink becomes darker.
//   2. Remove dark surroundings that touch the image edge (the table under a
//      phone photo, a scanner's black border). Dark areas inside the page,
//      like a filled table header with white text, are left alone.
//   3. Stretch the contrast so the darkest ink is black.
//   4. Measure the tilt (-6..6 degrees) and rotate the page straight.
//   5. Crop to the area that has ink, to save memory and time in OCR.

const BLOCK = 32;

export function prepareForOcr(input, width, height) {
  let gray = input;
  const frame = evenOutLighting(gray, width, height);
  clearFromEdges(gray, width, height);
  removeFrame(gray, width, height, frame);
  stretchContrast(gray);
  const angle = findSkewAngle(gray, width, height);
  if (Math.abs(angle) >= 0.1) gray = rotate(gray, width, height, angle);
  const box = inkBox(gray, width, height);
  if (box && (box.w < width || box.h < height)) {
    gray = cropTo(gray, width, box);
    return { gray, width: box.w, height: box.h, angle, crop: { x: box.x, y: box.y } };
  }
  return { gray, width, height, angle, crop: { x: 0, y: 0 } };
}

// RGBA (canvas ImageData) -> gray, in place of a new buffer.
export function toGray(rgba, width, height) {
  const gray = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    gray[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  }
  return gray;
}

const percentile = (values, p) => {
  const s = Float32Array.from(values).sort();
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0;
};

// Step 1 (+ finds the frame for step 2). Returns a block mask of the dark
// surroundings connected to the image edge.
function evenOutLighting(g, W, H) {
  const bw = Math.ceil(W / BLOCK);
  const bh = Math.ceil(H / BLOCK);
  const raw = new Float32Array(bw * bh);
  const sample = new Uint8Array(BLOCK * BLOCK);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      let n = 0;
      const yEnd = Math.min(H, by * BLOCK + BLOCK);
      const xEnd = Math.min(W, bx * BLOCK + BLOCK);
      for (let y = by * BLOCK; y < yEnd; y += 2) for (let x = bx * BLOCK; x < xEnd; x += 2) sample[n++] = g[y * W + x];
      const s = sample.subarray(0, n).sort();
      raw[by * bw + bx] = n ? s[Math.floor(n * 0.9)] : 255; // the paper, not the ink
    }
  }
  const paper = Math.max(percentile(raw, 0.75), 1);

  // Dark blocks connected to the image edge are the surroundings, not paper.
  const dark = (i) => raw[i] < 0.5 * paper;
  const frame = new Uint8Array(bw * bh);
  const stack = [];
  for (let x = 0; x < bw; x++) { stack.push(x, (bh - 1) * bw + x); }
  for (let y = 0; y < bh; y++) { stack.push(y * bw, y * bw + bw - 1); }
  while (stack.length) {
    const i = stack.pop();
    if (frame[i] || !dark(i)) continue;
    frame[i] = 1;
    const x = i % bw;
    const y = (i - x) / bw;
    if (x > 0) stack.push(i - 1);
    if (x < bw - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - bw);
    if (y < bh - 1) stack.push(i + bw);
  }

  // Background to divide by. Dark blocks (frame, or a filled header inside the
  // page) use the paper level instead, so white-on-dark text keeps its contrast.
  const bg = new Float32Array(bw * bh);
  for (let i = 0; i < bg.length; i++) bg[i] = dark(i) ? paper : raw[i];
  for (let pass = 0; pass < 2; pass++) {
    const c = bg.slice();
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        let s = 0;
        let k = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const yy = y + dy;
            const xx = x + dx;
            if (yy >= 0 && yy < bh && xx >= 0 && xx < bw) { s += c[yy * bw + xx]; k++; }
          }
        }
        bg[y * bw + x] = s / k;
      }
    }
  }
  for (let y = 0; y < H; y++) {
    const fy = Math.min(bh - 1, Math.max(0, y / BLOCK - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(bh - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < W; x++) {
      const fx = Math.min(bw - 1, Math.max(0, x / BLOCK - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(bw - 1, x0 + 1);
      const tx = fx - x0;
      const b = (bg[y0 * bw + x0] * (1 - tx) + bg[y0 * bw + x1] * tx) * (1 - ty)
        + (bg[y1 * bw + x0] * (1 - tx) + bg[y1 * bw + x1] * tx) * ty;
      const v = (g[y * W + x] / Math.max(b, 1)) * 255;
      g[y * W + x] = v > 255 ? 255 : v;
    }
  }
  return { mask: frame, bw, bh };
}

// Step 2a: dark pixels connected to the image's edge (a scanner's black
// border, the shadowed edge of the paper in a photo) become white. Printed
// text never touches the edge of the image, so no text is lost.
function clearFromEdges(g, W, H) {
  const DARK = 140;
  const stack = new Int32Array(W * H > 4e6 ? 4e6 : W * H);
  let top = 0;
  const push = (i) => { if (g[i] < DARK && top < stack.length) { g[i] = 255; stack[top++] = i; } };
  for (let x = 0; x < W; x++) { push(x); push((H - 1) * W + x); }
  for (let y = 0; y < H; y++) { push(y * W); push(y * W + W - 1); }
  while (top > 0) {
    const i = stack[--top];
    const x = i % W;
    if (x > 0) push(i - 1);
    if (x < W - 1) push(i + 1);
    if (i >= W) push(i - W);
    if (i < W * (H - 1)) push(i + W);
  }
}

// Step 2b: whiten the surroundings, plus a 2-block margin around them (the
// paper's edge and its shadow, which OCR would otherwise read as | or 1).
// 2 blocks is about 6.5 mm at 250 dpi: printers can't print that close to the
// edge of the paper, so no text is lost.
function removeFrame(g, W, H, { mask, bw, bh }) {
  if (!mask.some(Boolean)) return;
  const grown = mask.slice();
  for (let pass = 0; pass < 2; pass++) {
    const c = grown.slice();
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        if (c[y * bw + x]) continue;
        if ((x > 0 && c[y * bw + x - 1]) || (x < bw - 1 && c[y * bw + x + 1])
          || (y > 0 && c[(y - 1) * bw + x]) || (y < bh - 1 && c[(y + 1) * bw + x])) grown[y * bw + x] = 1;
      }
    }
  }
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      if (!grown[by * bw + bx]) continue;
      const yEnd = Math.min(H, by * BLOCK + BLOCK);
      const xEnd = Math.min(W, bx * BLOCK + BLOCK);
      for (let y = by * BLOCK; y < yEnd; y++) g.fill(255, y * W + bx * BLOCK, y * W + xEnd);
    }
  }
}

// Step 3: the darkest 0.2% of pixels become black; mid-greys get darker,
// which helps faint print.
function stretchContrast(g) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i++) hist[g[i]]++;
  const target = g.length * 0.002;
  let acc = 0;
  let lo = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) { lo = v; break; } }
  const hi = 235;
  if (hi - lo < 20) return; // blank page or no ink
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = v <= lo ? 0 : v >= hi ? 255 : Math.round(255 * ((v - lo) / (hi - lo)) ** 1.5);
  }
  for (let i = 0; i < g.length; i++) g[i] = lut[g[i]];
}

// Step 4: the tilt at which ink pixels line up into the sharpest rows
// (projection profile). Coarse 0.25 degree search, then 0.05 around the best.
export function findSkewAngle(g, W, H, maxDegrees = 6) {
  const step = Math.max(2, Math.round(Math.sqrt((W * H) / 400_000)));
  const pts = [];
  for (let y = 0; y < H; y += step) for (let x = 0; x < W; x += step) if (g[y * W + x] < 110) pts.push(x, y);
  if (pts.length < 400) return 0;
  const offset = W / step + 2;
  const rows = new Float64Array(Math.ceil((H + W) / step) + 8);
  const score = (deg) => {
    const a = (deg * Math.PI) / 180;
    const s = Math.sin(a);
    const c = Math.cos(a);
    rows.fill(0);
    for (let i = 0; i < pts.length; i += 2) rows[Math.round((pts[i + 1] * c - pts[i] * s) / step + offset)]++;
    let sum = 0;
    for (let i = 0; i < rows.length; i++) sum += rows[i] * rows[i];
    return sum;
  };
  let best = 0;
  let bestScore = score(0);
  for (let d = -maxDegrees; d <= maxDegrees + 1e-9; d += 0.25) {
    const s = score(d);
    if (s > bestScore * 1.0001) { bestScore = s; best = d; }
  }
  const coarse = best;
  for (let d = coarse - 0.25; d <= coarse + 0.25 + 1e-9; d += 0.05) {
    const s = score(d);
    if (s > bestScore) { bestScore = s; best = d; }
  }
  return Math.round(best * 100) / 100;
}

// Rotates the image so text tilted by `deg` becomes level. White outside.
export function rotate(g, W, H, deg) {
  const out = new Uint8Array(W * H);
  const a = (deg * Math.PI) / 180;
  const s = Math.sin(a);
  const c = Math.cos(a);
  const cx = W / 2;
  const cy = H / 2;
  for (let y = 0; y < H; y++) {
    const dy = y - cy;
    for (let x = 0; x < W; x++) {
      const dx = x - cx;
      const sx = c * dx - s * dy + cx;
      const sy = s * dx + c * dy + cy;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      if (x0 < 0 || y0 < 0 || x0 >= W - 1 || y0 >= H - 1) { out[y * W + x] = 255; continue; }
      const tx = sx - x0;
      const ty = sy - y0;
      const i = y0 * W + x0;
      out[y * W + x] = (g[i] * (1 - tx) + g[i + 1] * tx) * (1 - ty) + (g[i + W] * (1 - tx) + g[i + W + 1] * tx) * ty;
    }
  }
  return out;
}

// Step 5: the box around the ink, ignoring rows/columns with only a few
// stray dark pixels, plus a margin. null if there is no ink.
function inkBox(g, W, H) {
  const rowInk = new Uint32Array(H);
  const colInk = new Uint32Array(W);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (g[y * W + x] < 128) { rowInk[y]++; colInk[x]++; }
    }
  }
  const minRow = Math.max(2, W * 0.002);
  const minCol = Math.max(2, H * 0.002);
  let y0 = rowInk.findIndex((n) => n >= minRow);
  if (y0 < 0) return null;
  let y1 = H - 1 - [...rowInk].reverse().findIndex((n) => n >= minRow);
  let x0 = colInk.findIndex((n) => n >= minCol);
  let x1 = W - 1 - [...colInk].reverse().findIndex((n) => n >= minCol);
  const margin = Math.round(Math.min(W, H) * 0.02);
  y0 = Math.max(0, y0 - margin);
  x0 = Math.max(0, x0 - margin);
  y1 = Math.min(H - 1, y1 + margin);
  x1 = Math.min(W - 1, x1 + margin);
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function cropTo(g, W, box) {
  const out = new Uint8Array(box.w * box.h);
  for (let y = 0; y < box.h; y++) out.set(g.subarray((box.y + y) * W + box.x, (box.y + y) * W + box.x + box.w), y * box.w);
  return out;
}

// Grayscale buffer -> PGM image file bytes (Tesseract reads PGM directly,
// without the cost of encoding a PNG).
export function toPgm(gray, width, height) {
  const header = Buffer.from(`P5\n${width} ${height}\n255\n`, 'ascii');
  return Buffer.concat([header, Buffer.from(gray.buffer, gray.byteOffset, gray.length)]);
}
