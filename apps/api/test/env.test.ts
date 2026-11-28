import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv } from '../src/config/env.js';

const validEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  MINIO_ENDPOINT: 'localhost',
  MINIO_PORT: '9000',
  MINIO_USE_SSL: 'false',
  MINIO_ACCESS_KEY: 'access-key',
  MINIO_SECRET_KEY: 'secret-key-123',
  MINIO_BUCKET: 'obrador',
  N8N_WEBHOOK_BASE_URL: 'http://localhost:5678/webhook',
  N8N_WEBHOOK_HMAC_SECRET: 'x'.repeat(32),
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
};

describe('loadEnv', () => {
  it('parses a valid environment and applies defaults and coercion', () => {
    const withoutPort = { ...validEnv };
    delete withoutPort.PORT;
    const env = loadEnv(withoutPort);

    expect(env.PORT).toBe(3000);
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.MINIO_USE_SSL).toBe(false);
    expect(env.MINIO_PORT).toBe(9000);
  });

  it('fails listing every missing variable by name', () => {
    expect(() => loadEnv({ NODE_ENV: 'test' })).toThrow(EnvValidationError);

    try {
      loadEnv({ NODE_ENV: 'test' });
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('DATABASE_URL: missing');
      expect(message).toContain('JWT_ACCESS_SECRET: missing');
      expect(message).toContain('N8N_WEBHOOK_HMAC_SECRET: missing');
    }
  });

  it('rejects short secrets without echoing their value', () => {
    const shortSecret = 'too-short';
    try {
      loadEnv({ ...validEnv, JWT_ACCESS_SECRET: shortSecret });
      expect.unreachable('should have thrown');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('JWT_ACCESS_SECRET');
      expect(message).not.toContain(shortSecret);
    }
  });
});
