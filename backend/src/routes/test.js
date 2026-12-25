import { Router } from 'express';

// GET /api/test: smoke test that the API is reachable (no database involved).
export const testRouter = Router();

testRouter.get('/test', (_req, res) => {
  res.json({ message: 'PO tool API is running' });
});
