import { describe, it, expect } from 'vitest';
import request from 'supertest';
import express from 'express';
import { createApp } from '../src/app.js';
import { createApiLimiter } from '../src/middlewares/rateLimit.js';

const app = createApp();

describe('GET / & GET /health', () => {
  it('returns 200 API metadata at GET /', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: {
        name: 'PixelMart API',
        status: 'ok',
        health: '/health',
        api: '/api/v1',
      },
    });
  });

  it('reports degraded (503) with a stable envelope when MongoDB is down', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('degraded');
    expect(res.body.data.db).toBe('down');
    expect(typeof res.body.data.uptime).toBe('number');
    expect(res.body.data.timestamp).toBeTruthy();
  });
});

describe('security headers & CORS', () => {
  it('sets helmet headers and hides x-powered-by', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('allows configured origins with credentials', async () => {
    const res = await request(app).get('/api/v1/anything').set('Origin', 'http://localhost:5173');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('denies origins outside the allowlist', async () => {
    const res = await request(app).get('/api/v1/anything').set('Origin', 'http://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('answers CORS preflight for allowed origins', async () => {
    const res = await request(app)
      .options('/api/v1/products')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'GET');
    expect([200, 204]).toContain(res.status);
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
  });

  it('does not rate-limit /health (mounted only on /api)', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app).get('/health');
      expect(res.status).toBe(503); // never 429
    }
  });
});

describe('routing & error envelopes', () => {
  it('returns the 404 envelope for unknown routes', async () => {
    const res = await request(app).get('/api/v1/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toContain('/api/v1/does-not-exist');
  });

  it('rejects malformed JSON with a 400 envelope', async () => {
    const res = await request(app)
      .post('/api/v1/anything')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'Malformed JSON in request body' });
  });

  it('mounts the v1 router (empty routes fall through to 404, not a crash)', async () => {
    const res = await request(app).get('/api/v1');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});

describe('rate limiting', () => {
  it('returns the 429 envelope once the limit is exceeded', async () => {
    const limitedApp = express();
    limitedApp.use('/api', createApiLimiter({ windowMs: 60_000, limit: 2 }));
    limitedApp.use((_req, res) => res.status(200).json({ ok: true }));

    expect((await request(limitedApp).get('/api/x')).status).toBe(200);
    expect((await request(limitedApp).get('/api/x')).status).toBe(200);

    const third = await request(limitedApp).get('/api/x');
    expect(third.status).toBe(429);
    expect(third.body).toEqual({
      success: false,
      message: 'Too many requests, please try again later.',
    });
  });
});
