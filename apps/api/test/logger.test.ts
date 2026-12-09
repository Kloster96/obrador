import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/config/logger.js';

function capture(): { lines: string[]; stream: { write: (chunk: string) => void } } {
  const lines: string[] = [];
  return { lines, stream: { write: (chunk) => void lines.push(chunk) } };
}

describe('logger redaction', () => {
  it('redacts sensitive fields and keeps the rest', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', stream);

    logger.info(
      {
        password: 'hunter2',
        user: { token: 'abc', name: 'Ana' },
        req: { headers: { authorization: 'Bearer xyz', cookie: 'sid=1' } },
      },
      'login attempt',
    );

    const entry = JSON.parse(lines[0] ?? '{}');
    expect(entry.password).toBe('[REDACTED]');
    expect(entry.user.token).toBe('[REDACTED]');
    expect(entry.user.name).toBe('Ana');
    expect(entry.req.headers.authorization).toBe('[REDACTED]');
    expect(entry.req.headers.cookie).toBe('[REDACTED]');
    expect(lines[0]).not.toContain('hunter2');
  });

  it('redacts cookies, set-cookie, refresh tokens and password hashes', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', stream);

    logger.info(
      {
        cookie: 'refresh_token=abc',
        refresh_token: 'raw-refresh',
        user: { passwordHash: '$argon2id$x', refreshToken: 'r2', token: 't2' },
        req: { headers: { cookie: 'refresh_token=abc', 'x-refresh-token': 'r3' } },
        res: { headers: { 'set-cookie': ['refresh_token=zzz; HttpOnly'] } },
        headers: { 'set-cookie': 'refresh_token=yyy' },
        body: { newPassword: 'N3w-pass-123', currentPassword: 'Old-pass-123' },
        SMTP_PASS: 'smtp-secret-1',
        smtp: { SMTP_PASS: 'smtp-secret-2', pass: 'smtp-secret-3' },
      },
      'event',
    );

    const raw = lines[0] ?? '';
    for (const secret of [
      'refresh_token=abc',
      'raw-refresh',
      '$argon2id$x',
      'r2',
      't2',
      'r3',
      'zzz',
      'yyy',
      'N3w-pass-123',
      'Old-pass-123',
      'smtp-secret-1',
      'smtp-secret-2',
      'smtp-secret-3',
    ]) {
      expect(raw).not.toContain(secret);
    }
    const entry = JSON.parse(raw);
    expect(entry.res.headers['set-cookie']).toBe('[REDACTED]');
    expect(entry.body.newPassword).toBe('[REDACTED]');
  });
});
