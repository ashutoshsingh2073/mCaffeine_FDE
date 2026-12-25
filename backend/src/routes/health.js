import { Router } from 'express';
import { logger } from '../lib/logger.js';

// GET /health: 200 only when the app is up AND the database answers.
// `checkDb` is injectable so tests can simulate a database outage.
export function healthRouter({ checkDb }) {
  const router = Router();

  router.get('/health', async (_req, res) => {
    try {
      await checkDb();
      res.status(200).json({ status: 'ok', database: 'ok', time: new Date().toISOString() });
    } catch (err) {
      logger.error('Health check failed: database unreachable', { error: err.message });
      res.status(503).json({ status: 'error', database: 'unreachable', time: new Date().toISOString() });
    }
  });

  return router;
}
