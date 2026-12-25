// Loads backend/.env (if present) no matter which folder the process starts in.
// Import this FIRST in every entry point (server, scripts).
// On Render there is no .env file; variables come from the dashboard.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, '../../.env'), quiet: true });
