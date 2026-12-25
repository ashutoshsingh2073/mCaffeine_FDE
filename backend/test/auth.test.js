import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = 'test-secret-that-is-at-least-32-characters-long';
process.env.BCRYPT_ROUNDS = '4'; // fast hashing in tests
const { createApp } = await import('../src/app.js');
const { requireAuth, requireCreator, requireApprover } = await import('../src/middleware/auth.js');
const { SESSION_COOKIE, signSession } = await import('../src/lib/auth.js');

const ID = {
  creator1: '11111111-1111-4111-8111-111111111111',
  approver1: '33333333-3333-4333-8333-333333333333',
  lead1: '44444444-4444-4444-8444-444444444444',
};
const hash = bcrypt.hashSync('correct-password', 4);
let rows;

// In-memory stand-in for the users table.
const users = {
  async findByUsername(name) { return rows.find((u) => u.username === name) ?? null; },
  async findSessionUser(id, hash) {
    const u = rows.find((x) => x.id === id);
    return u ? { ...u, revoked: revoked.has(hash) } : null;
  },
  async revokeSession({ tokenHash }) { revoked.add(tokenHash); },
};
let revoked;

beforeEach(() => {
  revoked = new Set();
  rows = [
    { id: ID.creator1, username: 'creator1', full_name: 'Creator One', password_hash: hash, is_creator: true, is_approver: false, is_active: true },
    { id: ID.approver1, username: 'approver1', full_name: 'Approver One', password_hash: hash, is_creator: false, is_approver: true, is_active: true },
    { id: ID.lead1, username: 'lead1', full_name: 'Lead One', password_hash: hash, is_creator: true, is_approver: true, is_active: true },
  ];
});

const app = (opts = {}) => createApp({ checkDb: async () => {}, users, frontendDist: '/nonexistent', ...opts });
const cookieFor = (id) => `${SESSION_COOKIE}=${signSession(id)}`;
const login = (body) => request(app()).post('/api/auth/login').send(body);

test('login: missing fields -> 400', async () => {
  const res = await login({ username: 'creator1' });
  assert.equal(res.status, 400);
});

test('login: wrong password and unknown user give the same 401', async () => {
  const a = await login({ username: 'creator1', password: 'wrong' });
  const b = await login({ username: 'nobody', password: 'wrong' });
  assert.equal(a.status, 401);
  assert.equal(b.status, 401);
  assert.equal(a.body.error, b.body.error);
  assert.equal(a.headers['set-cookie'], undefined);
});

test('login: success sets an httpOnly, SameSite=Lax, 8-hour cookie; username is case-insensitive', async () => {
  const res = await login({ username: '  Creator1 ', password: 'correct-password' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.user, { id: ID.creator1, username: 'creator1', fullName: 'Creator One', isCreator: true, isApprover: false });
  assert.equal(res.body.user.password_hash, undefined);
  const cookie = res.headers['set-cookie'][0];
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Max-Age=28800/);
  assert.doesNotMatch(cookie, /Secure/); // not production
});

test('login: cookie is Secure in production', async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const res = await login({ username: 'creator1', password: 'correct-password' });
    assert.match(res.headers['set-cookie'][0], /Secure/);
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test('token contains only the user id (plus a random token id and iat/exp), no roles', async () => {
  const res = await login({ username: 'lead1', password: 'correct-password' });
  const token = res.headers['set-cookie'][0].split(';')[0].split('=')[1];
  const payload = jwt.decode(token);
  assert.deepEqual(Object.keys(payload).sort(), ['exp', 'iat', 'jti', 'sub']);
  assert.match(payload.jti, /^[0-9a-f-]{36}$/);
  const again = jwt.decode((await login({ username: 'lead1', password: 'correct-password' })).headers['set-cookie'][0].split(';')[0].split('=')[1]);
  assert.notEqual(again.jti, payload.jti, 'every login gets its own token id');
  assert.equal(payload.sub, ID.lead1);
  assert.equal(payload.exp - payload.iat, 8 * 60 * 60);
});

test('inactive user cannot log in', async () => {
  rows[0].is_active = false;
  const res = await login({ username: 'creator1', password: 'correct-password' });
  assert.equal(res.status, 401);
});

test('/me: 401 without a cookie', async () => {
  const res = await request(app()).get('/api/auth/me');
  assert.equal(res.status, 401);
});

test('/me: 401 with a tampered, wrongly-signed or expired token', async () => {
  const forged = jwt.sign({}, 'some-other-secret-some-other-secret!!', { subject: ID.lead1, jwtid: 'x' });
  const expired = jwt.sign({}, process.env.JWT_SECRET, { subject: ID.lead1, jwtid: 'x', expiresIn: -10 });
  const none = jwt.sign({ sub: ID.lead1 }, '', { algorithm: 'none' });
  for (const token of ['garbage', forged, expired, none]) {
    const res = await request(app()).get('/api/auth/me').set('Cookie', `${SESSION_COOKIE}=${token}`);
    assert.equal(res.status, 401, `token should be refused: ${token.slice(0, 20)}`);
  }
});

test('/me: returns the user with a valid cookie', async () => {
  const res = await request(app()).get('/api/auth/me').set('Cookie', cookieFor(ID.lead1));
  assert.equal(res.status, 200);
  assert.equal(res.body.user.isCreator, true);
  assert.equal(res.body.user.isApprover, true);
});

test('roles are re-read from the database on every request', async () => {
  const cookie = cookieFor(ID.creator1);
  rows[0].is_approver = true; // role granted after the token was issued
  const res = await request(app()).get('/api/auth/me').set('Cookie', cookie);
  assert.equal(res.body.user.isApprover, true);

  rows[0].is_active = false; // deactivated after the token was issued
  const res2 = await request(app()).get('/api/auth/me').set('Cookie', cookie);
  assert.equal(res2.status, 401);
});

test('a valid token for a user that no longer exists -> 401', async () => {
  const res = await request(app()).get('/api/auth/me').set('Cookie', cookieFor('99999999-9999-4999-8999-999999999999'));
  assert.equal(res.status, 401);
});

test('logout clears the cookie, even with no session', async () => {
  const res = await request(app()).post('/api/auth/logout');
  assert.equal(res.status, 204);
  assert.match(res.headers['set-cookie'][0], new RegExp(`^${SESSION_COOKIE}=;.*Expires=Thu, 01 Jan 1970`));
});

test('logout revokes the token on the server: a copied cookie stops working', async () => {
  // Log in and copy the cookie, then log out within the same second.
  const res = await login({ username: 'lead1', password: 'correct-password' });
  const copied = res.headers['set-cookie'][0].split(';')[0];
  assert.equal((await request(app()).get('/api/auth/me').set('Cookie', copied)).status, 200);
  assert.equal((await request(app()).post('/api/auth/logout').set('Cookie', copied)).status, 204);
  assert.equal((await request(app()).get('/api/auth/me').set('Cookie', copied)).status, 401);

  // A session on another device (a different token) is unaffected.
  const other = `${SESSION_COOKIE}=${jwt.sign({ iat: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET, { subject: ID.lead1, jwtid: 'other-device', expiresIn: 3600 })}`;
  assert.equal((await request(app()).get('/api/auth/me').set('Cookie', other)).status, 200);
});

test('odd usernames (NUL byte, unicode, huge) get 401 and never reach the database', async () => {
  let lookups = 0;
  const spy = { ...users, async findByUsername(n) { lookups++; return users.findByUsername(n); } };
  for (const username of ['lead1\u0000', 'léad1', 'x'.repeat(10000), "' OR '1'='1"]) {
    const res = await request(app({ users: spy })).post('/api/auth/login').send({ username, password: 'x' });
    assert.equal(res.status, 401, JSON.stringify(username).slice(0, 30));
  }
  assert.equal(lookups, 0);
});

test('malformed JSON -> 400 with a friendly message, no parser internals', async () => {
  const res = await request(app()).post('/api/auth/login').set('Content-Type', 'application/json').send('{"username": ');
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'The request body is not valid JSON.' });
});

test('API responses are not cacheable', async () => {
  const res = await request(app()).get('/api/auth/me');
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('rate limit: 5 failures for one account -> 429, even with the right password; other IPs unaffected', async () => {
  const a = app();
  const from = (ip) => (body) => request(a).post('/api/auth/login').set('X-Forwarded-For', ip).send(body);
  const attacker = from('203.0.113.10');
  for (let i = 0; i < 5; i++) assert.equal((await attacker({ username: 'creator1', password: `guess${i}` })).status, 401);
  const blocked = await attacker({ username: 'creator1', password: 'correct-password' });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error, 'Too many login attempts. Please wait 15 minutes and try again.');
  assert.ok(blocked.headers['retry-after']);
  // The real user on another IP can still log in.
  assert.equal((await from('198.51.100.20')({ username: 'creator1', password: 'correct-password' })).status, 200);
});

test('rate limit: successful logins do not count', async () => {
  const a = app();
  for (let i = 0; i < 8; i++) {
    const res = await request(a).post('/api/auth/login').set('X-Forwarded-For', '203.0.113.11').send({ username: 'lead1', password: 'correct-password' });
    assert.equal(res.status, 200);
  }
});

test('rate limit: 20 failures across many usernames from one IP -> 429', async () => {
  const a = app();
  let status;
  for (let i = 0; i < 21; i++) {
    status = (await request(a).post('/api/auth/login').set('X-Forwarded-For', '203.0.113.12').send({ username: `user${i}`, password: 'x' })).status;
  }
  assert.equal(status, 429);
});

test('rate limit: attacker cannot dodge it by sending a fake X-Forwarded-For (behind 1 proxy)', async () => {
  // Behind Render's proxy the header arrives as "<whatever client sent>, <real client IP>".
  // With trust proxy = 1 hop, req.ip is the rightmost (proxy-added) entry.
  const a = app();
  let last;
  for (let i = 0; i < 6; i++) {
    last = await request(a).post('/api/auth/login')
      .set('X-Forwarded-For', `10.0.0.${i}, 198.51.100.77`)
      .send({ username: 'creator1', password: `guess${i}` });
  }
  assert.equal(last.status, 429);
});

// Role guards, mounted on throwaway routes (the PO routes will use them later).
function guarded() {
  const a = express();
  a.use(cookieParser());
  a.get('/creator-only', requireAuth(users), requireCreator, (_req, res) => res.json({ ok: true }));
  a.get('/approver-only', requireAuth(users), requireApprover, (_req, res) => res.json({ ok: true }));
  return a;
}

test('role guards: 401 when not logged in, 403 without the role, 200 with it', async () => {
  const cases = [
    ['/creator-only', null, 401],
    ['/creator-only', ID.approver1, 403],
    ['/creator-only', ID.creator1, 200],
    ['/creator-only', ID.lead1, 200],
    ['/approver-only', null, 401],
    ['/approver-only', ID.creator1, 403],
    ['/approver-only', ID.approver1, 200],
    ['/approver-only', ID.lead1, 200],
  ];
  for (const [path, id, expected] of cases) {
    const req = request(guarded()).get(path);
    if (id) req.set('Cookie', cookieFor(id));
    const res = await req;
    assert.equal(res.status, expected, `${path} as ${id ?? 'anonymous'}`);
  }
});
