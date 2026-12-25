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

test('unknown routes return a friendly 404, no stack trace', async () => {
  const res = await request(createApp({ checkDb: async () => {} })).get('/nope');
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: 'Not found' });
});
