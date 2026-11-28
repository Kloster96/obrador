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
});
