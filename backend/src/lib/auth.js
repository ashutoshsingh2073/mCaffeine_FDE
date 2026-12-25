import jwt from 'jsonwebtoken';

export const SESSION_COOKIE = 'po_session';
export const SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours

function secret() {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new Error('JWT_SECRET is missing or shorter than 32 characters');
  return s;
}

// The token carries ONLY the user id (as `sub`). Roles are deliberately not in
// it: they are read from the database on every request, so a role change or a
// deactivation takes effect immediately instead of after the token expires.
export function signSession(userId) {
  return jwt.sign({}, secret(), { subject: String(userId), expiresIn: SESSION_TTL_SECONDS, algorithm: 'HS256' });
}

// Returns the user id, or throws if the token is invalid, tampered or expired.
export function verifySession(token) {
  const payload = jwt.verify(token, secret(), { algorithms: ['HS256'] });
  if (typeof payload.sub !== 'string') throw new Error('Token has no subject');
  return payload.sub;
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
