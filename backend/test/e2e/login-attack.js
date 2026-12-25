// Attacks the login of a RUNNING server like an outsider would, using the
// real database and the four real test users.
//   BASE_URL=http://localhost:4000 node test/e2e/login-attack.js
// Needs backend/.env: SEED_PASSWORD_* (to log in), JWT_SECRET (only to mint an
// already-expired token for the expiry test) and DATABASE_URL (only to switch
// a user off and back on).
// Not part of `npm test` (that suite needs no server or database).
import '../../src/lib/env.js';
import jwt from 'jsonwebtoken';
import { getPool } from '../../src/lib/db.js';

const BASE = process.env.BASE_URL || 'http://localhost:4000';
const PW = (u) => process.env[`SEED_PASSWORD_${u.toUpperCase()}`];
const results = [];
const check = (name, ok, detail = '') => results.push({ ok, name, detail });

async function call(path, { method = 'GET', body, cookie, rawBody, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body || rawBody ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: rawBody ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text, setCookie: res.headers.get('set-cookie'), headers: res.headers };
}
const login = (username, password, headers) => call('/api/auth/login', { method: 'POST', body: { username, password }, headers });
const cookieOf = (r) => r.setCookie?.split(';')[0];
const leaky = (r) => /at \w+ \(|node_modules|SyntaxError|stack|\/src\//i.test(r.text);
// Each attack batch pretends to come from its own IP so a rate limiter (if any)
// doesn't mask the other results. Only honoured if the server trusts the proxy header.
let ipN = 1; const fakeIp = () => ({ 'X-Forwarded-For': `203.0.113.${ipN++}` });

const ALL = ['creator1', 'creator2', 'approver1', 'lead1'];
const EXPECTED = {
  creator1: { isCreator: true, isApprover: false }, creator2: { isCreator: true, isApprover: false },
  approver1: { isCreator: false, isApprover: true }, lead1: { isCreator: true, isApprover: true },
};

// ---------- 1. Credentials ----------
let r = await login('lead1', 'wrong-password', fakeIp());
check('wrong password -> 401', r.status === 401, `${r.status} ${r.text}`);
const wrongMsg = r.json?.error;
r = await login('no-such-user', 'whatever', fakeIp());
check('unknown user -> 401 with the same message', r.status === 401 && r.json?.error === wrongMsg, `${r.status} ${r.text}`);
r = await login('lead1', PW('lead1').toUpperCase(), fakeIp());
check('password is case-sensitive', r.status === 401, `${r.status}`);

for (const [label, body] of [
  ['empty object', {}], ['empty strings', { username: '', password: '' }], ['spaces only', { username: '   ', password: '   ' }],
  ['missing password', { username: 'lead1' }], ['array/object types', { username: ['lead1'], password: { $ne: null } }],
  ['number types', { username: 123, password: 456 }], ['null values', { username: null, password: null }],
]) {
  r = await call('/api/auth/login', { method: 'POST', body, headers: fakeIp() });
  check(`bad input (${label}) -> 400/401, friendly`, [400, 401].includes(r.status) && !leaky(r) && !r.setCookie, `${r.status} ${r.text}`);
}

r = await call('/api/auth/login', { method: 'POST', rawBody: '{"username": "lead1", ', headers: fakeIp() });
check('malformed JSON -> 400 with a friendly message (no parser internals)', r.status === 400 && !leaky(r) && !/Unexpected|position|JSON at/i.test(r.text), `${r.status} ${r.text}`);
r = await call('/api/auth/login', { method: 'POST', rawBody: 'username=lead1&password=x', headers: { ...fakeIp(), 'Content-Type': 'application/x-www-form-urlencoded' } });
check('form-encoded body -> 400', r.status === 400 && !leaky(r), `${r.status} ${r.text}`);

r = await login('a'.repeat(10_000), 'x', fakeIp());
check('10k-char username -> 401, no crash', r.status === 401 && !leaky(r), `${r.status}`);
let t = Date.now();
r = await login('lead1', 'p'.repeat(500_000), fakeIp());
check('500k-char password -> 401 fast (not hashed)', r.status === 401 && Date.now() - t < 1500, `${r.status} in ${Date.now() - t}ms`);
r = await call('/api/auth/login', { method: 'POST', rawBody: JSON.stringify({ username: 'lead1', password: 'x'.repeat(2_000_000) }), headers: fakeIp() });
check('2 MB body -> 413, friendly', r.status === 413 && !leaky(r), `${r.status} ${r.text.slice(0, 80)}`);

for (const u of ["' OR '1'='1' --", "lead1' --", "lead1'; DROP TABLE users; --", "\" OR \"\"=\"", "lead1\u0000", "léad1", "lead1\n"]) {
  r = await login(u, "' OR '1'='1", fakeIp());
  check(`injection/odd username ${JSON.stringify(u)} -> 401, no 500`, r.status === 401 && !leaky(r), `${r.status} ${r.text}`);
}
r = await login('lead1', "' OR '1'='1' --", fakeIp());
check('SQL injection in password -> 401', r.status === 401, `${r.status}`);

// Timing: does an unknown username answer noticeably faster than a known one?
const time = async (u) => { const s = performance.now(); await login(u, 'wrong-password', fakeIp()); return performance.now() - s; };
const known = [], unknown = [];
for (let i = 0; i < 5; i++) { known.push(await time('lead1')); unknown.push(await time(`ghost${i}`)); }
const med = (a) => a.sort((x, y) => x - y)[2];
check('timing: unknown user not faster than wrong password (within 35%)', med(unknown) > med(known) * 0.65,
  `known ${med(known).toFixed(0)}ms vs unknown ${med(unknown).toFixed(0)}ms`);

// ---------- 2. All four users log in and get the right roles ----------
const cookies = {};
for (const u of ALL) {
  r = await login(u.toUpperCase(), PW(u), fakeIp());
  cookies[u] = cookieOf(r);
  const ok = r.status === 200 && r.json?.user?.isCreator === EXPECTED[u].isCreator && r.json?.user?.isApprover === EXPECTED[u].isApprover;
  check(`login ${u} -> 200 with correct roles`, ok, `${r.status} ${JSON.stringify(r.json?.user ?? r.json)}`);
  const sc = r.setCookie || '';
  const age = Number(/Max-Age=(\d+)/.exec(sc)?.[1]);
  check(`  ${u} cookie: HttpOnly + SameSite=Lax, 8h`, /HttpOnly/.test(sc) && /SameSite=Lax/.test(sc) && age === 8 * 3600, sc.replace(/=[^;]+/, '=<jwt>'));
  const p = jwt.decode(cookies[u].split('=')[1]);
  check(`  ${u} token holds only the user id`, JSON.stringify(Object.keys(p).sort()) === '["exp","iat","sub"]' && p.exp - p.iat === 8 * 3600, JSON.stringify(p));
}

// ---------- 3. Cookie attacks ----------
r = await call('/api/auth/me');
check('no cookie -> 401', r.status === 401, `${r.status}`);
const good = cookies.creator1.split('=')[1];
const [h, p, s] = good.split('.');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const forgedPayload = { ...JSON.parse(Buffer.from(p, 'base64url')), sub: jwt.decode(cookies.lead1.split('=')[1]).sub };
const attacks = {
  'garbage': 'not-a-jwt',
  'empty': '',
  'signature changed': `${h}.${p}.${s.slice(0, -2)}${s.slice(-2) === 'AA' ? 'BB' : 'AA'}`,
  'payload swapped to lead1 (old signature)': `${h}.${b64(forgedPayload)}.${s}`,
  'alg=none, no signature': `${b64({ alg: 'none', typ: 'JWT' })}.${b64(forgedPayload)}.`,
  'signed with a guessed secret': jwt.sign({}, 'secret', { subject: forgedPayload.sub }),
  'expired (real secret, exp in the past)': jwt.sign({ iat: Math.floor(Date.now() / 1000) - 9 * 3600 }, process.env.JWT_SECRET, { subject: forgedPayload.sub, expiresIn: 3600 }),
  'real secret but HS512': jwt.sign({}, process.env.JWT_SECRET, { subject: forgedPayload.sub, algorithm: 'HS512' }),
  'real secret, sub not a uuid': jwt.sign({}, process.env.JWT_SECRET, { subject: "1' OR '1'='1" }),
  'real secret, unknown uuid': jwt.sign({}, process.env.JWT_SECRET, { subject: '00000000-0000-4000-8000-000000000000' }),
};
for (const [label, token] of Object.entries(attacks)) {
  r = await call('/api/auth/me', { cookie: `po_session=${token}` });
  check(`cookie: ${label} -> 401`, r.status === 401 && !leaky(r), `${r.status} ${r.text}`);
}
r = await call('/api/auth/me', { headers: { Authorization: `Bearer ${good}` } });
check('token in Authorization header (not cookie) is not accepted', r.status === 401, `${r.status}`);

// ---------- 4. Switched-off user ----------
const pool = getPool();
try {
  await pool.query("UPDATE users SET is_active = false WHERE username = 'creator2'");
  r = await call('/api/auth/me', { cookie: cookies.creator2 });
  check('switched off: existing session -> 401 immediately', r.status === 401, `${r.status}`);
  r = await login('creator2', PW('creator2'), fakeIp());
  check('switched off: cannot log in (same generic message)', r.status === 401 && r.json?.error === wrongMsg, `${r.status} ${r.text}`);
} finally {
  await pool.query("UPDATE users SET is_active = true WHERE username = 'creator2'");
}

// ---------- 5. Logout ----------
r = await login('approver1', PW('approver1'), fakeIp());
const stolen = cookieOf(r);
r = await call('/api/auth/logout', { method: 'POST', cookie: stolen });
check('logout -> 204 and clears cookie', r.status === 204 && /po_session=;/.test(r.setCookie || ''), `${r.status}`);
r = await call('/api/auth/me', { cookie: stolen });
check('a copied cookie stops working after logout', r.status === 401, `${r.status} (200 means the old token still works)`);

// ---------- 6. Brute force ----------
let first429 = null, last;
for (let i = 1; i <= 30; i++) {
  last = await login('creator1', `guess-${i}`, { 'X-Forwarded-For': '198.51.100.7' });
  if (last.status === 429) { first429 = i; break; }
}
check('brute force: 429 after repeated failures', first429 !== null, first429 ? `429 on attempt ${first429}: ${last.text}` : 'never limited in 30 tries');
if (first429) {
  r = await login('creator1', PW('creator1'), { 'X-Forwarded-For': '198.51.100.7' });
  check('brute force: still blocked even with the right password', r.status === 429, `${r.status}`);
  r = await login('creator1', PW('creator1'), { 'X-Forwarded-For': '198.51.100.99' });
  check('brute force: a different IP is not blocked', r.status === 200, `${r.status}`);
  check('brute force: Retry-After / RateLimit headers present', !!(last.headers.get('retry-after') || last.headers.get('ratelimit')), `retry-after=${last.headers.get('retry-after')}`);
}

await pool.end();
const failed = results.filter((x) => !x.ok);
for (const x of results) console.log(`${x.ok ? 'PASS' : 'FAIL'}  ${x.name}${x.ok ? '' : `\n        -> ${x.detail}`}`);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
