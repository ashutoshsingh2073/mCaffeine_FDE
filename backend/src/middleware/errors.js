import { logger } from '../lib/logger.js';

export function notFound(req, res) {
  res.status(404).json({ error: 'Not found' });
}

// Friendly messages for errors thrown by Express's body parser.
const PARSER_MESSAGES = {
  'entity.parse.failed': 'The request body is not valid JSON.',
  'entity.too.large': 'The request is too large.',
  'encoding.unsupported': 'Unsupported request encoding.',
  'charset.unsupported': 'Unsupported request encoding.',
};

// Last middleware. Users never see a stack trace or library internals.
// 5xx: logged as error with the stack. 4xx: logged as a warning, no stack.
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  const status = err.status || err.statusCode || 500;
  const meta = { method: req.method, path: req.originalUrl, status, error: err.message };

  if (status >= 500) {
    logger.error('Request failed', { ...meta, stack: err.stack });
    // 502 etc. from our own HttpError carry a safe message; anything else is generic.
    const safe = err.expose && status !== 500 ? err.message : 'Something went wrong. Please try again.';
    return res.status(status === 500 || !err.expose ? 500 : status).json({ error: safe });
  }

  logger.warn('Request rejected', meta);
  const message = PARSER_MESSAGES[err.type] ?? (err.expose ? err.message : 'The request could not be processed.');
  const body = { error: message };
  if (err.field) body.field = err.field;
  if (err.issues) body.issues = err.issues; // validation problems blocking a submit
  res.status(status).json(body);
}
