import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { logger } from '../lib/logger.js';

const WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MESSAGE = 'Too many login attempts. Please wait 15 minutes and try again.';

// Login brute-force protection. Only FAILED attempts count
// (skipSuccessfulRequests), so a user who types their password right is never
// slowed down. Two limits, both per client IP:
//   - perAccount: 5 failures for the same username from the same IP
//   - perIp:     20 failures across any usernames from the same IP
// Once a limit is hit, even the correct password gets 429 until the window ends.
//
// req.ip is only the real client IP because app.set('trust proxy', N) matches
// Render's proxy chain (see TRUST_PROXY_HOPS in app.js). Counters live in this
// process's memory: fine for one free instance, reset on restart/redeploy.
export function loginRateLimiters({ perAccount = 5, perIp = 20, windowMs = WINDOW_MS } = {}) {
  const common = {
    windowMs,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8', // RateLimit + RateLimit-Policy headers
    legacyHeaders: false,
    handler: (req, res, _next, options) => {
      logger.warn('Login rate limit hit', { ip: req.ip, username: req.body?.username, limit: options.limit });
      res.set('Retry-After', String(Math.ceil(windowMs / 1000)));
      res.status(429).json({ error: MESSAGE });
    },
  };
  const usernameOf = (req) =>
    typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase().slice(0, 64) : '';

  return [
    rateLimit({ ...common, limit: perIp, keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip)}` }),
    rateLimit({ ...common, limit: perAccount, keyGenerator: (req) => `acct:${ipKeyGenerator(req.ip)}:${usernameOf(req)}` }),
  ];
}
