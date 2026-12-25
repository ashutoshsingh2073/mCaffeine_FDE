// Minimal structured logger: one JSON line per event on stdout/stderr,
// so entries show up (with timestamps) in Render's log viewer.
// LOG_LEVEL=silent turns logging off (used by the API test runner).
function write(level, message, meta = {}) {
  if (process.env.LOG_LEVEL === 'silent') return;
  const entry = { time: new Date().toISOString(), level, message, ...meta };
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else console.log(line);
}

export const logger = {
  info: (message, meta) => write('info', message, meta),
  warn: (message, meta) => write('warn', message, meta),
  error: (message, meta) => write('error', message, meta),
};
