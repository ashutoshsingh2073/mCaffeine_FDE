import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createApp } from './app.js';
import { logger } from './lib/logger.js';

// Load backend/.env no matter which folder the process is started from.
// On Render there is no .env file; variables come from the dashboard.
// (Safe to run after the imports above: env vars are only read at request/startup time.)
dotenv.config({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env'), quiet: true });

const port = Number(process.env.PORT) || 4000;

createApp().listen(port, () => {
  logger.info('Server started', { port });
});

process.on('unhandledRejection', (err) => logger.error('Unhandled rejection', { error: String(err) }));
