import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { Express } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildPageMeta, paginationQuerySchema } from '@obrador/shared';
import { createApp } from '../src/app.js';
import { createLogger } from '../src/config/logger.js';
import { AppError } from '../src/http/errors.js';
import {
  extendRequestTimeout,
  nodeServerTimeouts,
  UPLOAD_REQUEST_TIMEOUT_MS,
} from '../src/http/request-timeout.js';
import { S3_REQUEST_TIMEOUT_MS } from '../src/storage/s3-storage.js';
import { validate } from '../src/http/validate.js';

const WEB_ORIGIN = 'http://localhost:5173';
const FAKE_CUIL = '20-12345678-6';

/** Forged errors shaped like Prisma's: their message (and stack) embeds the call arguments. */
function prismaLikeError(name: string, extra: Record<string, unknown> = {}): Error {
  const err = new Error(
    `Invalid \`prisma.employee.create()\` invocation: { cuil: "${FAKE_CUIL}" }`,
  );
  err.name = name;
  return Object.assign(err, { clientVersion: '7.10.1' }, extra);
}

function buildApp(options: { requestTimeoutMs?: number } = {}) {
  const lines: string[] = [];
  const logger = createLogger('info', { write: (chunk: string) => void lines.push(chunk) });
  const app = createApp({
    logger,
    webOrigin: WEB_ORIGIN,
    ...options,
    routes(app: Express) {
      app.get('/boom-app-error', () => {
        throw new AppError(409, 'CONFLICT', 'Ya existe un registro con esos datos.', {
          field: 'email',
        });
      });
      app.get('/boom-unexpected', () => {
        throw new Error('db password leaked: hunter2');
      });
      app.get('/boom-status-without-expose', () => {
        // A 4xx status alone is not enough to be trusted: only exposable http-errors are mapped.
        throw Object.assign(new Error('internal detail'), { status: 418 });
      });
      app.get('/boom-prisma-validation', () => {
        throw prismaLikeError('PrismaClientValidationError');
      });
      app.get('/boom-prisma-known', () => {
        throw prismaLikeError('PrismaClientKnownRequestError', {
          code: 'P2002',
          meta: {
            modelName: 'Employee',
            target: ['organizationId', 'cuil'],
            driverAdapterError: { cause: { originalMessage: `Key (cuil)=(${FAKE_CUIL})` } },
          },
        });
      });
      app.get('/boom-adapter', () => {
        const err = new Error(`duplicate key: (cuil)=(${FAKE_CUIL})`);
        err.name = 'DriverAdapterError';
        throw Object.assign(err, { cause: { message: FAKE_CUIL } });
      });
      app.get('/boom-async', async () => {
        await Promise.resolve();
        throw new Error('async failure hunter2');
      });
      app.get('/slow', (_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) res.json({ ok: true });
        }, 300);
      });
      app.get('/slow-but-allowed', extendRequestTimeout(2_000), (_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) res.json({ ok: true });
        }, 300);
      });
      app.get('/still-too-slow', extendRequestTimeout(100), (_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) res.json({ ok: true });
        }, 300);
      });
      app.post(
        '/echo/:id',
        validate({
          params: z.object({ id: z.uuid() }).strict(),
          query: z.object({ dry: z.enum(['true', 'false']).optional() }).strict(),
          body: z.object({ name: z.string().min(1).max(50) }).strict(),
        }),
        (req, res) => {
          res.json({ body: req.validated.body, params: req.validated.params });
        },
      );
      app.get('/list', validate({ query: paginationQuerySchema }), (req, res) => {
        const query = req.validated.query as { page: number; limit: number };
        res.json({ meta: buildPageMeta(query, 1234) });
      });
    },
  });
  return { app, lines };
}

describe('error handling', () => {
  it('serializes AppError with the uniform shape and the request id', async () => {
    const res = await request(buildApp().app).get('/boom-app-error');

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: {
        code: 'CONFLICT',
        message: 'Ya existe un registro con esos datos.',
        details: { field: 'email' },
        requestId: res.headers['x-request-id'],
      },
    });
  });

  it('hides the cause of unexpected errors (sync and async) and never returns stacks', async () => {
    const { app, lines } = buildApp();
    for (const path of ['/boom-unexpected', '/boom-async']) {
      const res = await request(app).get(path);

      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain('hunter2');
      expect(raw).not.toMatch(/\bat\s.+\(/);
      expect(raw).not.toContain('stack');
    }
    // The cause is still available to operators, tagged with the request id.
    expect(lines.some((l) => l.includes('requestId') && l.includes('Unhandled error'))).toBe(true);
  });

  it('never logs the message, stack or raw meta of a Prisma error (they embed arguments)', async () => {
    const { app, lines } = buildApp();
    for (const path of ['/boom-prisma-validation', '/boom-prisma-known', '/boom-adapter']) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(500);
    }
    const logged = lines.filter((l) => l.includes('Unhandled error'));
    expect(logged).toHaveLength(3);
    for (const line of logged) expect(line).not.toContain('12345678');
    // What is safe to keep: name, code and the model and fields of the constraint.
    const known = JSON.parse(logged[1]!);
    expect(known.err).toMatchObject({
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
      meta: { modelName: 'Employee', target: ['organizationId', 'cuil'] },
    });
    expect(known.err.stack).toMatch(/^\s+at /);
    expect(JSON.parse(logged[2]!).err.name).toBe('DriverAdapterError');
  });

  it('answers unknown routes with the uniform 404 shape', async () => {
    const res = await request(buildApp().app).get('/nope');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(typeof res.body.error.message).toBe('string');
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('maps malformed JSON to 400 and oversized bodies to 413', async () => {
    const { app } = buildApp();

    const bad = await request(app)
      .post('/echo/x')
      .set('Content-Type', 'application/json')
      .send('{"name":');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');

    const big = await request(app)
      .post('/echo/x')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ name: 'x'.repeat(1_100_000) }));
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('body-parser client errors', () => {
  it('maps an unsupported charset to 415 without leaking details or logging an error', async () => {
    const { app, lines } = buildApp();
    const res = await request(app)
      .post('/echo/x')
      .set('Content-Type', 'application/json; charset=latin1')
      .send('{"name":"x"}');

    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
    expect(JSON.stringify(res.body)).not.toContain('latin1');
    expect(lines.some((l) => l.includes('Unhandled error'))).toBe(false);
  });

  it('maps an unsupported content-encoding to 415', async () => {
    const { app, lines } = buildApp();
    const res = await request(app)
      .post('/echo/x')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'x-unknown')
      .send('{"name":"x"}');

    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(JSON.stringify(res.body)).not.toContain('x-unknown');
    expect(lines.some((l) => l.includes('Unhandled error'))).toBe(false);
  });

  it('keeps unexpected errors that merely carry a status as 500', async () => {
    const { app, lines } = buildApp();
    const res = await request(app).get('/boom-status-without-expose');

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(lines.some((l) => l.includes('Unhandled error'))).toBe(true);
  });
});

describe('request id', () => {
  it('generates one per request and exposes it as a header', async () => {
    const { app } = buildApp();
    const first = await request(app).get('/health');
    const second = await request(app).get('/health');

    expect(first.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.headers['x-request-id']).not.toBe(second.headers['x-request-id']);
  });

  it('honors a well-formed incoming id and replaces a malformed one', async () => {
    const { app } = buildApp();

    const ok = await request(app).get('/health').set('X-Request-Id', 'trace-1234-abcd');
    expect(ok.headers['x-request-id']).toBe('trace-1234-abcd');

    const evil = await request(app).get('/health').set('X-Request-Id', 'a b\tinjected "line"');
    expect(evil.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('tags the request log line with the id and never logs the query string', async () => {
    const { app, lines } = buildApp();
    const res = await request(app).get('/health?token=super-secret-token');

    const entry = lines.map((l) => JSON.parse(l)).find((e) => e.msg === 'request completed');
    expect(entry.requestId).toBe(res.headers['x-request-id']);
    expect(entry.status).toBe(200);
    expect(entry.path).toBe('/health');
    expect(lines.join('')).not.toContain('super-secret-token');
  });
});

describe('validate middleware', () => {
  const id = '3f2b1c0e-8a4d-4b6e-9c1f-0a1b2c3d4e5f';

  it('passes valid input through as parsed data', async () => {
    const res = await request(buildApp().app).post(`/echo/${id}`).send({ name: 'Ana' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ body: { name: 'Ana' }, params: { id } });
  });

  it('rejects extra fields (mass assignment) thanks to strict schemas', async () => {
    const res = await request(buildApp().app)
      .post(`/echo/${id}`)
      .send({ name: 'Ana', role: 'ADMIN', organizationId: 'other', isActive: true });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.requestId).toBeTruthy();
    expect(JSON.stringify(res.body.error.details)).toContain('role');
  });

  it('rejects invalid params, query and body, reporting where each problem is', async () => {
    const res = await request(buildApp().app).post('/echo/not-a-uuid?dry=maybe&x=1').send({});

    expect(res.status).toBe(400);
    const locations = (res.body.error.details as { location: string }[]).map((d) => d.location);
    expect(new Set(locations)).toEqual(new Set(['params', 'query', 'body']));
  });

  it('never echoes submitted values in the error details', async () => {
    const res = await request(buildApp().app)
      .post(`/echo/${id}`)
      .send({ name: 'Ana', password: 'hunter2-secret' });

    expect(JSON.stringify(res.body)).not.toContain('hunter2-secret');
  });
});

describe('pagination', () => {
  it('applies defaults', async () => {
    const res = await request(buildApp().app).get('/list');

    expect(res.body.meta).toEqual({ page: 1, limit: 20, total: 1234, totalPages: 62 });
  });

  it('caps the limit at 100', async () => {
    const res = await request(buildApp().app).get('/list?limit=5000');

    expect(res.status).toBe(200);
    expect(res.body.meta.limit).toBe(100);
  });

  it('rejects invalid pagination input', async () => {
    const res = await request(buildApp().app).get('/list?limit=-1');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('security headers', () => {
  it('sets a strict API CSP and the usual hardening headers', async () => {
    const res = await request(buildApp().app).get('/health');

    expect(res.headers['content-security-policy']).toBe(
      "default-src 'none';frame-ancestors 'none'",
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('also sets them on error responses', async () => {
    const res = await request(buildApp().app).get('/nope');

    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('CORS', () => {
  it('allows the configured origin with credentials', async () => {
    const res = await request(buildApp().app).get('/health').set('Origin', WEB_ORIGIN);

    expect(res.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers.vary).toContain('Origin');
  });

  it('does not allow any other origin, including look-alikes', async () => {
    const { app } = buildApp();
    for (const origin of [
      'https://evil.example',
      'http://localhost:5174',
      `${WEB_ORIGIN}.evil.example`,
      'null',
    ]) {
      const res = await request(app).get('/health').set('Origin', origin);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  it('answers the preflight for the configured origin only', async () => {
    const { app } = buildApp();
    const ok = await request(app)
      .options('/health')
      .set('Origin', WEB_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-requested-with,authorization');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(ok.headers['access-control-allow-headers']?.toLowerCase()).toContain('x-requested-with');

    const denied = await request(app)
      .options('/health')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('request timeout', () => {
  it('aborts slow requests with 503 REQUEST_TIMEOUT', async () => {
    const res = await request(buildApp({ requestTimeoutMs: 50 }).app).get('/slow');

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REQUEST_TIMEOUT');
  });

  it('lets fast requests complete', async () => {
    const res = await request(buildApp({ requestTimeoutMs: 5000 }).app).get('/health');

    expect(res.status).toBe(200);
  });

  it('lets a route ask for a longer limit (uploads), and only that route', async () => {
    const { app } = buildApp({ requestTimeoutMs: 50 });
    expect((await request(app).get('/slow-but-allowed')).status).toBe(200);
    expect((await request(app).get('/slow')).status).toBe(503);
  });

  it('still cuts a route that outlives its longer limit', async () => {
    const res = await request(buildApp({ requestTimeoutMs: 50 }).app).get('/still-too-slow');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REQUEST_TIMEOUT');
  });

  it('answers 503 and drops the socket when the timer fires while the body is still arriving', async () => {
    const { app } = buildApp({ requestTimeoutMs: 100 });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const started = Date.now();
      const { raw, closed } = await new Promise<{ raw: string; closed: boolean }>((resolve) => {
        const socket = connect(port, '127.0.0.1');
        let raw = '';
        socket.on('data', (chunk) => (raw += chunk.toString()));
        // Declares 1000 bytes, sends 5 and then goes quiet: a trickling body.
        socket.write(
          'POST /echo/x HTTP/1.1\r\nHost: t\r\nContent-Type: application/json\r\n' +
            'Content-Length: 1000\r\n\r\n{"nam',
        );
        socket.on('close', () => resolve({ raw, closed: true }));
        setTimeout(() => {
          socket.destroy();
          resolve({ raw, closed: false });
        }, 3_000);
      });
      expect(raw).toMatch(/^HTTP\/1\.1 503/);
      expect(raw.toLowerCase()).toContain('connection: close');
      expect(raw).toContain('REQUEST_TIMEOUT');
      expect(closed).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_500);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps the socket alive when the timer fires after the body was fully read', async () => {
    const { app } = buildApp({ requestTimeoutMs: 50 });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const raw = await new Promise<string>((resolve) => {
        const socket = connect(port, '127.0.0.1');
        let raw = '';
        socket.on('data', (chunk) => {
          raw += chunk.toString();
          if (raw.includes('REQUEST_TIMEOUT')) {
            socket.destroy();
            resolve(raw);
          }
        });
        socket.write('GET /slow HTTP/1.1\r\nHost: t\r\n\r\n');
      });
      expect(raw).toMatch(/^HTTP\/1\.1 503/);
      expect(raw.toLowerCase()).not.toContain('connection: close');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('sets the Node server limit to the longest route limit (uploads), headers stay short', () => {
    expect(nodeServerTimeouts(30_000)).toEqual({
      requestTimeout: UPLOAD_REQUEST_TIMEOUT_MS,
      headersTimeout: 15_000,
    });
    expect(nodeServerTimeouts(200_000).requestTimeout).toBe(200_000);
    expect(nodeServerTimeouts(5_000).headersTimeout).toBe(5_000);
  });

  it('gives uploads 120 s, and the storage gives up on a hung put well before that', () => {
    expect(UPLOAD_REQUEST_TIMEOUT_MS).toBe(120_000);
    expect(S3_REQUEST_TIMEOUT_MS).toBeLessThan(UPLOAD_REQUEST_TIMEOUT_MS);
  });
});
