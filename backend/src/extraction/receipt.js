// The "reading receipt": proof, signed by the server, of how a PDF was read.
//
// POST /api/pos/extract reads a PDF without saving anything. When the creator
// later saves the PO with that same PDF, the browser sends the receipt back.
// The server only trusts it if the signature is valid, it hasn't expired, it
// was issued to this user, and the uploaded file is byte-for-byte the file
// that was read (SHA-256). A receipt that fails any of these is refused (the
// creator is asked to read the PDF again), never quietly downgraded to
// "manual", which would hide a changed total from the approver.
// Saving with no receipt at all means the details were typed by hand.
// So the browser can never claim "text_layer" or invent an extracted total.
import crypto from 'node:crypto';

const VERSION = 1;
export const RECEIPT_TTL_SECONDS = 8 * 60 * 60; // same as a login session
const METHODS = new Set(['text_layer', 'ocr']);

function key() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not set');
  // A separate key derived from the app secret, used only for receipts.
  return crypto.createHmac('sha256', secret).update('po-extraction-receipt-v1').digest();
}

export const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

// `sha` may be given instead of `buffer` (OCR jobs drop the PDF bytes early).
export function signReceipt({ userId, buffer, sha, method, extractedTotalPaise }) {
  const body = Buffer.from(JSON.stringify({
    v: VERSION,
    sha: sha ?? sha256(buffer),
    uid: userId,
    m: method,
    t: extractedTotalPaise ?? null,
    exp: Math.floor(Date.now() / 1000) + RECEIPT_TTL_SECONDS,
  })).toString('base64url');
  const mac = crypto.createHmac('sha256', key()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

// Returns { ok: true, method, extractedTotalPaise }
//      or { ok: false, reason: 'expired' | 'invalid' }.
export function verifyReceipt(receipt, { userId, buffer }) {
  const invalid = { ok: false, reason: 'invalid' };
  if (typeof receipt !== 'string' || receipt.length > 2000) return invalid;
  const [body, mac, extra] = receipt.split('.');
  if (!body || !mac || extra !== undefined) return invalid;
  const expected = crypto.createHmac('sha256', key()).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return invalid;
  let claims;
  try { claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return invalid; }
  if (claims?.v !== VERSION || !METHODS.has(claims.m)) return invalid;
  if (claims.uid !== userId || claims.sha !== sha256(buffer)) return invalid;
  const t = claims.t;
  if (t !== null && !Number.isSafeInteger(t)) return invalid;
  // Checked last: only a receipt that is otherwise genuine is "expired".
  if (typeof claims.exp !== 'number' || claims.exp < Date.now() / 1000) return { ok: false, reason: 'expired' };
  return { ok: true, method: claims.m, extractedTotalPaise: t };
}
