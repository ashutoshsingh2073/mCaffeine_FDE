import { logger } from '../lib/logger.js';

export function notFound(req, res) {
  res.status(404).json({ error: 'Not found' });
}

// Last middleware: log the full error, but never send a stack trace to the user.
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  const status = err.status || err.statusCode || 500;
  logger.error('Request failed', {
    method: req.method,
    path: req.originalUrl,
    status,
    error: err.message,
    stack: err.stack,
  });
  const message = status < 500 && err.expose !== false ? err.message : 'Something went wrong. Please try again.';
  res.status(status).json({ error: message });
}
