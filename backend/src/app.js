import express from 'express';
import cors from 'cors';
import { healthRouter } from './routes/health.js';
import { testRouter } from './routes/test.js';
import { notFound, errorHandler } from './middleware/errors.js';
import { pingDatabase } from './lib/db.js';

export function createApp({ checkDb = pingDatabase } = {}) {
  const app = express();

  app.use(cors({ origin: process.env.CORS_ORIGIN || true, credentials: true }));
  app.use(express.json({ limit: '1mb' }));

  app.use(healthRouter({ checkDb }));
  app.use('/api', testRouter);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
