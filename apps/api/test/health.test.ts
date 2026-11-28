import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { healthResponseSchema } from '@obrador/shared';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';

const app = createApp({ logger: createLogger('silent') });

describe('GET /health', () => {
  it('returns ok with a body matching the shared schema', async () => {
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(healthResponseSchema.safeParse(res.body).success).toBe(true);
  });

  it('exposes only status and uptime', async () => {
    const res = await request(app).get('/health');

    expect(Object.keys(res.body).sort()).toEqual(['status', 'uptimeSeconds']);
  });

  it('answers 404 JSON for unknown routes and sets security headers', async () => {
    const res = await request(app).get('/nope');

    expect(res.status).toBe(404);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
