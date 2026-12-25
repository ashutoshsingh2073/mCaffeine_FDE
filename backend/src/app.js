import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { healthRouter } from './routes/health.js';
import { testRouter } from './routes/test.js';
import { authRouter } from './routes/auth.js';
import { poRouter, approvalsRouter } from './routes/pos.js';
import { notFound, errorHandler } from './middleware/errors.js';
import { getPool, pingDatabase } from './lib/db.js';
import { createUserRepo } from './repositories/users.js';
import { createPoRepo } from './repositories/pos.js';
import { createStorage } from './lib/storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Built React app (created by `npm run build` at the repo root).
const DEFAULT_FRONTEND_DIST = path.resolve(__dirname, '../../frontend/dist');

export function createApp({
  checkDb = pingDatabase,
  users = createUserRepo(getPool),
  pos = createPoRepo(getPool),
  storage = createStorage(),
  frontendDist = DEFAULT_FRONTEND_DIST,
  rateLimit = {},
  extractLimit, // optional override of the PDF-reading rate limit (tests)
} = {}) {
  const app = express();
  // Render terminates HTTPS at a proxy that appends the client IP to
  // X-Forwarded-For. Trusting exactly N hops makes req.ip the IP that proxy saw
  // (the rightmost-but-N entry), which the client cannot spoof by sending its
  // own X-Forwarded-For. Never use `true`: that trusts the client-supplied
  // leftmost entry and lets anyone dodge the login rate limit.
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));

  // In production the frontend is served from this same origin, so CORS is not
  // needed. It is only enabled when CORS_ORIGIN is set (e.g. a separate dev server).
  if (process.env.CORS_ORIGIN) {
    app.use(cors({ origin: process.env.CORS_ORIGIN, credentials: true }));
  }
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // API and health routes come first so they are never shadowed by the SPA.
  app.use(healthRouter({ checkDb }));
  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }); // never cache API answers
  app.use('/api', testRouter);
  app.use('/api/auth', authRouter({ users, rateLimit }));
  app.use('/api/pos', poRouter({ users, pos, storage, ...(extractLimit && { extractLimit }) }));
  app.use('/api/approvals', approvalsRouter({ users, pos }));
  app.use('/api', notFound); // unknown /api/* paths get a JSON 404, not index.html

  // Serve the React build, and send index.html for any other GET so that
  // client-side routes (e.g. /pos/123) survive a page refresh.
  const indexHtml = path.join(frontendDist, 'index.html');
  if (fs.existsSync(indexHtml)) {
    app.use(express.static(frontendDist, { index: false, maxAge: '1h' }));
    app.get('/{*splat}', (_req, res) => res.sendFile(indexHtml));
  }

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
