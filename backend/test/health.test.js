import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';

test('GET /api/test responds', async () => {
  const res = await request(createApp({ checkDb: async () => {} })).get('/api/test');
  assert.equal(res.status, 200);
  assert.equal(res.body.message, 'PO tool API is running');
});

test('GET /health is 200 when the database answers', async () => {
  const res = await request(createApp({ checkDb: async () => {} })).get('/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ok');
});

test('GET /health is 503 when the database is unreachable', async () => {
  const app = createApp({ checkDb: async () => { throw new Error('connection refused'); } });
  const res = await request(app).get('/health');
  assert.equal(res.status, 503);
  assert.equal(res.body.database, 'unreachable');
});

test('unknown routes return a friendly 404 when no frontend build exists', async () => {
  const app = createApp({ checkDb: async () => {}, frontendDist: '/nonexistent' });
  const res = await request(app).get('/nope');
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: 'Not found' });
});

test('serves the React app and falls back to index.html for client routes', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<div id="root"></div>');
  const app = createApp({ checkDb: async () => {}, frontendDist: dist });

  const page = await request(app).get('/pos/123');
  assert.equal(page.status, 200);
  assert.match(page.text, /id="root"/);

  const api = await request(app).get('/api/does-not-exist');
  assert.equal(api.status, 404);
  assert.deepEqual(api.body, { error: 'Not found' });
});
