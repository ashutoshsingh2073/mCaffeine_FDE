import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  SESSION_COOKIE, USERNAME_RE, MAX_PASSWORD_LENGTH, dummyHash, signSession, verifySession, tokenHash,
  sessionCookieOptions, clearSessionCookieOptions, toPublicUser,
} from '../lib/auth.js';
import { requireAuth } from '../middleware/auth.js';
import { loginRateLimiters } from '../middleware/rateLimit.js';
import { logger } from '../lib/logger.js';

const INVALID = 'Invalid username or password.';

export function authRouter({ users, rateLimit = {} }) {
  const router = Router();

  router.post('/login', ...loginRateLimiters(rateLimit), async (req, res) => {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!username || !password) {
      return res.status(400).json({ error: 'Enter your username and password.' });
    }

    // Only look up usernames that could exist (same rule as the DB CHECK).
    // This also keeps odd input (e.g. NUL bytes) away from Postgres.
    // Every failure path still does one bcrypt compare, so all failures take
    // about the same time and timing doesn't reveal which usernames exist.
    const plausible = USERNAME_RE.test(username) && password.length <= MAX_PASSWORD_LENGTH;
    const user = plausible ? await users.findByUsername(username) : null;
    const passwordOk = await bcrypt.compare(
      password.slice(0, MAX_PASSWORD_LENGTH),
      user?.password_hash ?? (await dummyHash()),
    );
    if (!user || !passwordOk || !user.is_active) {
      logger.warn('Login failed', {
        username: username.slice(0, 64),
        ip: req.ip,
        forwardedFor: req.get('x-forwarded-for'), // to verify TRUST_PROXY_HOPS on Render
      });
      return res.status(401).json({ error: INVALID });
    }

    res.cookie(SESSION_COOKIE, signSession(user.id), sessionCookieOptions());
    logger.info('Login succeeded', { userId: user.id, username: user.username, ip: req.ip });
    res.json({ user: toPublicUser(user) });
  });

  // Logout ends the session on the server too: this exact token is recorded as
  // revoked, so a copied cookie is useless afterwards. Other devices stay
  // logged in. Works even if the cookie is already invalid (nothing to revoke).
  router.post('/logout', async (req, res) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (token) {
      try {
        const { userId, expiresAt } = verifySession(token);
        await users.revokeSession({ tokenHash: tokenHash(token), userId, expiresAt });
        logger.info('Logout', { userId });
      } catch (err) {
        // Invalid/expired token: nothing to revoke. A database error here is
        // logged; the cookie is still cleared below.
        if (!(err instanceof jwt.JsonWebTokenError)) { // TokenExpiredError is a subclass
          logger.error('Logout: could not revoke session', { error: err.message });
        }
      }
    }
    res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions());
    res.status(204).end();
  });

  // Who am I? Used by the frontend on every page load to restore the session.
  router.get('/me', requireAuth(users), (req, res) => {
    res.json({ user: req.user });
  });

  return router;
}
