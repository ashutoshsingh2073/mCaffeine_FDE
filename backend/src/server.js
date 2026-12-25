import 'dotenv/config';
import { createApp } from './app.js';
import { logger } from './lib/logger.js';

const port = Number(process.env.PORT) || 4000;

createApp().listen(port, () => {
  logger.info('Server started', { port });
});

process.on('unhandledRejection', (err) => logger.error('Unhandled rejection', { error: String(err) }));
