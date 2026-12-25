import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

export const SESSION_COOKIE = 'po_session';
export const SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 hours

// Same rule as the users_username_format CHECK in the database.
export const USERNAME_RE = /^[a-z0-9._-]{3,50}$/;
export const MAX_PASSWORD_LENGTH = 200;

export function bcryptRounds() {
  return Number(process.env.BCRYPT_ROUNDS) || 12;
}

// A real bcrypt hash with the SAME cost as real users' hashes. Login compares
// against it when the username doesn't exist, so "no such user" takes as long
// as "wrong password" and response time doesn't reveal which usernames exist.
let dummyHashPromise;
export function dummyHash() {
  dummyHashPromise ??= bcrypt.hash('not-a-real-password', bcryptRounds());
  return dummyHashPromise;
}

function secret() {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error('JWT_SECRET is missing or shorter than 32 characters');
  return s;
}

// The token carries ONLY the user id (as `sub`). Roles are deliberately not in
// it: they are read from the database on every request, so a role change or a
// deactivation takes effect immediately instead of after the token expires.
// The token carries the user id (sub) plus a random token id (jti). The jti
// holds no user data; it only makes every login a distinct token, so logging
// out on one device never logs out another session of the same user.
export function signSession(userId) {
  return jwt.sign({}, secret(), {
    subject: String(userId), jwtid: crypto.randomUUID(), expiresIn: SESSION_TTL_SECONDS, algorithm: 'HS256',
  });
}

// Returns { userId, expiresAt } or throws if the token is invalid, tampered or
// expired. Only HS256 is accepted (blocks alg=none and algorithm swaps).
export function verifySession(token) {
  const payload = jwt.verify(token, secret(), { algorithms: ['HS256'] });
  if (typeof payload.sub !== 'string' || typeof payload.exp !== 'number' || typeof payload.jti !== 'string') {
    throw new Error('Malformed token');
  }
  return { userId: payload.sub, expiresAt: new Date(payload.exp * 1000) };
}

// What we store for a logged-out token: a fingerprint, never the token itself.
export function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function baseCookieOptions() {
  return {
    httpOnly: true,                                   // JavaScript can't read it (XSS can't steal it)
    secure: process.env.NODE_ENV === 'production',    // HTTPS-only on the live site
    sameSite: 'lax',                                  // not sent on cross-site POSTs (CSRF)
    path: '/',
  };
}

export function sessionCookieOptions() {
  return { ...baseCookieOptions(), maxAge: SESSION_TTL_SECONDS * 1000 };
}

// clearCookie must use the same attributes the cookie was set with.
export function clearSessionCookieOptions() {
  return baseCookieOptions();
}

// The user object we expose to the API: never includes password_hash.
export function toPublicUser(row) {
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    isCreator: row.is_creator,
    isApprover: row.is_approver,
  };
}
