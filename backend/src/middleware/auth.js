import {
  SESSION_COOKIE, verifySession, tokenHash, toPublicUser, clearSessionCookieOptions,
} from '../lib/auth.js';

// 401: no valid login. Reads the session cookie, verifies the JWT, then loads
// the user FRESH from the database (so roles and is_active are always current)
// and refuses tokens that were logged out.
export function requireAuth(users) {
  return async (req, res, next) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token) return res.status(401).json({ error: 'Please log in.' });

    let session;
    try {
      session = verifySession(token);
    } catch {
      res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions());
      return res.status(401).json({ error: 'Your session has expired. Please log in again.' });
    }

    const user = await users.findSessionUser(session.userId, tokenHash(token));
    if (!user || !user.is_active || user.revoked) {
      res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions());
      return res.status(401).json({ error: 'Please log in.' });
    }

    req.user = toPublicUser(user);
    next();
  };
}

// 403: logged in, but without the Creator role. Use after requireAuth.
export function requireCreator(req, res, next) {
  if (!req.user?.isCreator) return res.status(403).json({ error: 'You need the Creator role to do this.' });
  next();
}

// 403: logged in, but without the Approver role. Use after requireAuth.
export function requireApprover(req, res, next) {
  if (!req.user?.isApprover) return res.status(403).json({ error: 'You need the Approver role to do this.' });
  next();
}
