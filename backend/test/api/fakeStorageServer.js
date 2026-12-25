// A local stand-in for the Supabase Storage HTTP API, so tests never touch
// the real bucket. The app talks to it through the REAL supabase-js client
// (only SUPABASE_URL differs), so upload / remove / createSignedUrl are
// exercised end to end. Implements just the endpoints the app uses:
//   POST   /storage/v1/object/:bucket/:path          upload (x-upsert: false -> 409 if it exists)
//   DELETE /storage/v1/object/:bucket                 { prefixes: [...] }
//   POST   /storage/v1/object/sign/:bucket/:path     { expiresIn } -> { signedURL }
//   GET    /storage/v1/object/sign/:bucket/:path?token=...   download with a valid, unexpired token
//   GET    /storage/v1/object/public/:bucket/:path   always refused (private bucket)
import http from 'node:http';
import crypto from 'node:crypto';

export async function startFakeStorage({ key = 'test-service-key', bucket = 'po-pdfs-test' } = {}) {
  const files = new Map(); // path -> Buffer
  const secret = crypto.randomBytes(32);
  const state = { failUploads: false, failRemoves: false, requests: [] };

  const sign = (path, exp) => {
    const body = Buffer.from(JSON.stringify({ path, exp })).toString('base64url');
    const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    return `${body}.${mac}`;
  };
  const verify = (token) => {
    const [body, mac] = String(token).split('.');
    if (!body || !mac) return null;
    const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
    return JSON.parse(Buffer.from(body, 'base64url').toString());
  };
  const send = (res, status, obj, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(obj));
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // storage, v1, object, ...
    state.requests.push(`${req.method} ${url.pathname}`);
    if (parts[0] !== 'storage' || parts[1] !== 'v1' || parts[2] !== 'object') return send(res, 404, { error: 'not_found' });

    // Signed download needs no API key (that's the point of a signed URL).
    if (req.method === 'GET' && parts[3] === 'sign') {
      const path = parts.slice(5).join('/');
      const claims = verify(url.searchParams.get('token'));
      if (!claims || claims.path !== path) return send(res, 400, { error: 'InvalidSignature' });
      if (claims.exp * 1000 < Date.now()) return send(res, 400, { error: 'ExpiredToken' });
      if (!files.has(path)) return send(res, 404, { error: 'not_found' });
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      return res.end(files.get(path));
    }
    if (req.method === 'GET' && parts[3] === 'public') return send(res, 400, { error: 'Bucket is not public' });

    if (req.headers.authorization !== `Bearer ${key}`) return send(res, 401, { error: 'Unauthorized' });

    if (req.method === 'POST' && parts[3] === 'sign') {
      if (parts[4] !== bucket) return send(res, 404, { error: 'Bucket not found' });
      const path = parts.slice(5).join('/');
      if (!files.has(path)) return send(res, 404, { error: 'not_found', message: 'Object not found' });
      const { expiresIn } = JSON.parse(body.toString() || '{}');
      const exp = Math.floor(Date.now() / 1000) + Number(expiresIn);
      return send(res, 200, { signedURL: `/object/sign/${bucket}/${path}?token=${sign(path, exp)}`, expiresIn });
    }
    if (req.method === 'POST') {
      if (parts[3] !== bucket) return send(res, 404, { error: 'Bucket not found' });
      if (state.failUploads) return send(res, 503, { error: 'Service Unavailable' });
      const path = parts.slice(4).join('/');
      if (files.has(path) && req.headers['x-upsert'] !== 'true') return send(res, 409, { error: 'Duplicate', message: 'The resource already exists' });
      files.set(path, body);
      return send(res, 200, { Key: `${bucket}/${path}`, Id: crypto.randomUUID() });
    }
    if (req.method === 'DELETE' && parts.length === 4 && parts[3] === bucket) {
      if (state.failRemoves) return send(res, 503, { error: 'Service Unavailable' });
      const { prefixes = [] } = JSON.parse(body.toString() || '{}');
      const removed = prefixes.filter((p) => files.delete(p)).map((name) => ({ name }));
      return send(res, 200, removed);
    }
    return send(res, 404, { error: 'not_found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    key,
    bucket,
    files,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
