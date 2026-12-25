import './lib/env.js'; // must be first: loads backend/.env before anything reads process.env
import { createApp } from './app.js';
import { logger } from './lib/logger.js';

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  logger.error('JWT_SECRET is missing or shorter than 32 characters; refusing to start');
  process.exit(1);
}

const port = Number(process.env.PORT) || 4000;

createApp().listen(port, () => {
  logger.info('Server started', { port, env: process.env.NODE_ENV || 'development' });
});

process.on('unhandledRejection', (err) => logger.error('Unhandled rejection', { error: String(err) }));
