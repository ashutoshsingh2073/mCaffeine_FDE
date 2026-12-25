import { Router } from 'express';
import bcrypt from 'bcryptjs';
import {
  SESSION_COOKIE, signSession, sessionCookieOptions, clearSessionCookieOptions, toPublicUser,
} from '../lib/auth.js';
import { requireAuth } from '../middleware/auth.js';
import { logger } from '../lib/logger.js';

// Compared against when the username doesn't exist, so a wrong username takes
// as long as a wrong password (no timing hint about which usernames exist).
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);
const INVALID = 'Invalid username or password.';

export function authRouter({ users }) {
  const router = Router();

  router.post('/login', async (req, res) => {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!username || !password) {
      return res.status(400).json({ error: 'Enter your username and password.' });
    }
    if (username.length > 50 || password.length > 200) {
      return res.status(401).json({ error: INVALID });
    }

    const user = await users.findByUsername(username);
    const passwordOk = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !passwordOk || !user.is_active) {
      logger.warn('Login failed', { username, ip: req.ip });
      return res.status(401).json({ error: INVALID });
    }

    res.cookie(SESSION_COOKIE, signSession(user.id), sessionCookieOptions());
    logger.info('Login succeeded', { userId: user.id, username: user.username });
    res.json({ user: toPublicUser(user) });
  });

  router.post('/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions());
    res.status(204).end();
  });

  // Who am I? Used by the frontend on every page load to restore the session.
  router.get('/me', requireAuth(users), (req, res) => {
    res.json({ user: req.user });
  });

  return router;
}
