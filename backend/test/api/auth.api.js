// Login, sessions and role checks for all four users, against the real
// schema (users, revoked_sessions) in a throwaway database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { setup, ALL_USERS, USERS, password } from './harness.js';

let t;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); });

let ip = 1;
const login = (body) => request(t.app).post('/api/auth/login').set('X-Forwarded-For', `203.0.113.${ip++ % 250}`).send(body);
const me = (cookie) => { const r = request(t.app).get('/api/auth/me'); if (cookie) r.set('Cookie', cookie); return r; };

test('all four users log in and get their roles; password hashes are bcrypt', async () => {
  for (const u of ALL_USERS) {
    const r = await login({ username: u.toUpperCase(), password: password(u) });
    assert.equal(r.status, 200, u);
    assert.equal(r.body.user.isCreator, USERS[u].isCreator, u);
    assert.equal(r.body.user.isApprover, USERS[u].isApprover, u);
    assert.equal(r.body.user.password_hash, undefined);
    const cookie = r.headers['set-cookie'][0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Max-Age=28800/);
    const payload = jwt.decode(cookie.split(';')[0].split('=')[1]);
    assert.deepEqual(Object.keys(payload).sort(), ['exp', 'iat', 'jti', 'sub']);
    assert.equal(payload.sub, t.ids[u]);
    assert.match(payload.jti, /^[0-9a-f-]{36}$/);
  }
  const hashes = (await t.pool.query('SELECT password_hash FROM users')).rows;
  assert.ok(hashes.every((h) => /^\$2[aby]\$\d\d\$/.test(h.password_hash)));
});

test('wrong password, unknown user, empty and odd input: 400/401, same message, no cookie', async () => {
  const wrong = await login({ username: 'lead1', password: 'nope' });
  const unknown = await login({ username: 'ghost', password: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.error, unknown.body.error);
  for (const body of [{}, { username: '' }, { username: 'lead1', password: '' }, { username: ['lead1'], password: {} },
    { username: "' OR '1'='1' --", password: "' OR '1'='1" }, { username: 'lead1\u0000', password: 'x' }, { username: 'x'.repeat(10000), password: 'x' }]) {
    const r = await login(body);
    assert.ok([400, 401].includes(r.status), JSON.stringify(body).slice(0, 40));
    assert.equal(r.headers['set-cookie'], undefined);
  }
});

test('requests without a valid session: 401 on every protected route', async () => {
  const id = await t.poInState('creator1', 'SUBMITTED');
  const forged = jwt.sign({}, 'not-the-secret-not-the-secret-123', { subject: t.ids.lead1, jwtid: 'x' });
  const noJti = jwt.sign({}, process.env.JWT_SECRET, { subject: t.ids.lead1, expiresIn: 3600 });
  const expired = jwt.sign({ iat: Math.floor(Date.now() / 1000) - 9 * 3600 }, process.env.JWT_SECRET, { subject: t.ids.lead1, jwtid: 'x', expiresIn: 3600 });
  for (const cookie of [null, 'po_session=garbage', `po_session=${forged}`, `po_session=${expired}`, `po_session=${noJti}`]) {
    for (const [m, p] of [['get', '/api/auth/me'], ['get', '/api/pos'], ['post', '/api/pos'], ['get', `/api/pos/${id}`], ['get', `/api/pos/${id}/pdf`],
      ['put', `/api/pos/${id}`], ['post', `/api/pos/${id}/submit`], ['post', `/api/pos/${id}/approve`], ['post', `/api/pos/${id}/reject`], ['get', '/api/approvals']]) {
      const r = request(t.app)[m](p);
      if (cookie) r.set('Cookie', cookie);
      assert.equal((await r).status, 401, `${m} ${p} with ${cookie?.slice(0, 20)}`);
    }
  }
});

test('logout revokes the token in the database: a copied cookie stops working', async () => {
  const r = await login({ username: 'approver1', password: password('approver1') });
  const copied = r.headers['set-cookie'][0].split(';')[0];
  assert.equal((await me(copied)).status, 200);
  assert.equal((await request(t.app).post('/api/auth/logout').set('Cookie', copied)).status, 204);
  assert.equal((await me(copied)).status, 401);
  assert.equal((await t.pool.query('SELECT count(*) AS n FROM revoked_sessions')).rows[0].n, 1);
  // A session of the same user issued at a different time (another device) still works.
  const otherDevice = `po_session=${jwt.sign({ iat: Math.floor(Date.now() / 1000) - 120 }, process.env.JWT_SECRET, { subject: t.ids.approver1, jwtid: crypto.randomUUID(), expiresIn: 3600 })}`;
  assert.equal((await me(otherDevice)).status, 200);
});

test('a switched-off user is locked out immediately, sessions included', async () => {
  await t.pool.query("UPDATE users SET is_active = false WHERE username = 'creator2'");
  try {
    assert.equal((await me(t.cookies.creator2)).status, 401);
    assert.equal((await login({ username: 'creator2', password: password('creator2') })).status, 401);
    assert.equal((await t.req('get', '/api/pos', 'creator2')).status, 401);
  } finally {
    await t.pool.query("UPDATE users SET is_active = true WHERE username = 'creator2'");
  }
});

test('roles are read from the database on every request (role removed -> 403 at once)', async () => {
  const id = await t.poInState('creator1', 'SUBMITTED');
  await t.pool.query("UPDATE users SET is_approver = false, is_creator = true WHERE username = 'lead1'");
  try {
    assert.equal((await t.approve('lead1', id)).status, 403);
    assert.equal((await t.req('get', '/api/approvals', 'lead1')).status, 403);
  } finally {
    await t.pool.query("UPDATE users SET is_approver = true WHERE username = 'lead1'");
  }
  assert.equal((await t.approve('lead1', id)).status, 200);
});

test('database refuses a user with no role', async () => {
  const e = await t.pool.query("INSERT INTO users (username, password_hash) VALUES ('norole', 'x')").then(() => null, (x) => x);
  assert.match(e.message, /users_has_a_role/);
});

test('login brute force -> 429 with a friendly message, even with the right password', async () => {
  const attacker = '198.51.100.66';
  let last;
  for (let i = 0; i < 6; i++) {
    last = await request(t.app).post('/api/auth/login').set('X-Forwarded-For', attacker).send({ username: 'creator1', password: `guess-${i}` });
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.error, 'Too many login attempts. Please wait 15 minutes and try again.');
  const right = await request(t.app).post('/api/auth/login').set('X-Forwarded-For', attacker).send({ username: 'creator1', password: password('creator1') });
  assert.equal(right.status, 429);
  const elsewhere = await request(t.app).post('/api/auth/login').set('X-Forwarded-For', '198.51.100.67').send({ username: 'creator1', password: password('creator1') });
  assert.equal(elsewhere.status, 200);
});

test('/health is OK with the database up', async () => {
  const r = await request(t.app).get('/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.database, 'ok');
});

// Two logins of the same user in the same second used to get identical tokens,
// so logging out one logged out the other. Fixed with a random jti.
test('two logins in the same second are separate sessions', async () => {
  const [a, b] = await Promise.all([
    login({ username: 'lead1', password: password('lead1') }),
    login({ username: 'lead1', password: password('lead1') }),
  ]);
  const ca = a.headers['set-cookie'][0].split(';')[0];
  const cb = b.headers['set-cookie'][0].split(';')[0];
  await request(t.app).post('/api/auth/logout').set('Cookie', ca);
  assert.notEqual(ca, cb);
  assert.equal((await me(ca)).status, 401, 'device A is logged out');
  assert.equal((await me(cb)).status, 200, 'logging out device A must not log out device B');
  assert.equal((await me(t.cookies.lead1)).status, 200, 'older session unaffected');
});
