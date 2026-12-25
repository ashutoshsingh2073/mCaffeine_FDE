// Is this buffer really a PDF? Checks the content, not the file name or the
// browser-supplied MIME type (both are trivially faked).
// - It must start with the PDF header "%PDF-1.x" / "%PDF-2.x". The spec allows
//   a little junk before it, so we look in the first 1 KB.
// - It must contain the end-of-file marker "%%EOF" near the end, which catches
//   truncated uploads. Some writers add trailing bytes, so we look in the last 2 KB.
export function looksLikePdf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return false;
  const head = buffer.subarray(0, 1024).toString('latin1');
  const headerAt = head.search(/%PDF-[12]\.\d/);
  if (headerAt === -1) return false;
  const tail = buffer.subarray(Math.max(0, buffer.length - 2048)).toString('latin1');
  return tail.includes('%%EOF');
}
