import { describe, expect, it } from 'vitest';
import { EnvValidationError, loadEnv } from '../src/config/env.js';

const validEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  S3_ENDPOINT: 'http://localhost:9000',
  S3_ACCESS_KEY: 'access-key',
  S3_SECRET_KEY: 'secret-key-123',
  S3_BUCKET: 'obrador',
  N8N_WEBHOOK_BASE_URL: 'http://localhost:5678/webhook',
  N8N_WEBHOOK_HMAC_SECRET: 'x'.repeat(32),
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  LOGIN_THROTTLE_SECRET: 'c'.repeat(32),
};

describe('loadEnv', () => {
  it('parses a valid environment and applies defaults and coercion', () => {
    const withoutPort = { ...validEnv };
    delete withoutPort.PORT;
    const env = loadEnv(withoutPort);

    expect(env.PORT).toBe(3000);
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.S3_REGION).toBe('us-east-1');
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
  });

  it('applies defaults to the non-secret Phase 1 variables', () => {
    const env = loadEnv(validEnv);

    expect(env.WEB_ORIGIN).toBe('http://localhost:5173');
    expect(env.WEB_BASE_URL).toBe('http://localhost:5173');
    expect(env.SMTP_HOST).toBe('localhost');
    expect(env.SMTP_PORT).toBe(1025);
    expect(env.MAIL_FROM).toBe('Obrador <no-reply@obrador.local>');
    expect(env.REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  it('rejects a WEB_ORIGIN that is not an origin (path or trailing slash)', () => {
    expect(() => loadEnv({ ...validEnv, WEB_ORIGIN: 'http://localhost:5173/app' })).toThrow(
      EnvValidationError,
    );
    expect(loadEnv({ ...validEnv, WEB_ORIGIN: 'https://obrador.example.com' }).WEB_ORIGIN).toBe(
      'https://obrador.example.com',
    );
  });

  it('parses S3_FORCE_PATH_STYLE=false', () => {
    expect(loadEnv({ ...validEnv, S3_FORCE_PATH_STYLE: 'false' }).S3_FORCE_PATH_STYLE).toBe(false);
  });

  it('rejects short S3 credentials without echoing their value', () => {
    const shortSecret = 'short';
    try {
      loadEnv({ ...validEnv, S3_SECRET_KEY: shortSecret });
      expect.unreachable('should have thrown');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('S3_SECRET_KEY');
      expect(message).not.toContain(shortSecret);
    }
    expect(() => loadEnv({ ...validEnv, S3_ACCESS_KEY: 'ab' })).toThrow(EnvValidationError);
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
      expect(message).toContain('LOGIN_THROTTLE_SECRET: missing');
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

  it('does not require a refresh signing secret and ignores a leftover JWT_REFRESH_SECRET line', () => {
    // Refresh tokens are opaque random values stored as SHA-256: nothing signs them.
    expect(() => loadEnv(validEnv)).not.toThrow();
    for (const leftover of ['', 'short', 'b'.repeat(64)]) {
      const env = loadEnv({ ...validEnv, JWT_REFRESH_SECRET: leftover });
      expect(env).not.toHaveProperty('JWT_REFRESH_SECRET');
    }
  });

  it('requires LOGIN_THROTTLE_SECRET (min 32 chars, no default) without echoing it', () => {
    const withoutSecret = { ...validEnv };
    delete withoutSecret.LOGIN_THROTTLE_SECRET;
    expect(() => loadEnv(withoutSecret)).toThrow(/LOGIN_THROTTLE_SECRET: missing/);

    const shortSecret = 'short-throttle-secret';
    try {
      loadEnv({ ...validEnv, LOGIN_THROTTLE_SECRET: shortSecret });
      expect.unreachable('should have thrown');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('LOGIN_THROTTLE_SECRET');
      expect(message).not.toContain(shortSecret);
    }
  });
});
