import { describe, expect, it } from 'vitest';
import { COMMON_PASSWORDS } from '../../src/auth/common-passwords.js';
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  validatePassword,
} from '../../src/auth/password-policy.js';

const EMAIL = 'juan.perez@example.test';

describe('password policy', () => {
  it('accepts a long, uncommon password without composition rules', () => {
    expect(validatePassword('correct horse battery', { email: EMAIL })).toEqual({ ok: true });
  });

  it('rejects passwords shorter than the minimum', () => {
    const result = validatePassword('a'.repeat(MIN_PASSWORD_LENGTH - 1), { email: EMAIL });
    expect(result).toMatchObject({ ok: false, reason: 'TOO_SHORT' });
  });

  it('accepts exactly the minimum and the maximum length', () => {
    expect(
      validatePassword('x7Qm'.repeat(3).slice(0, MIN_PASSWORD_LENGTH), { email: EMAIL }).ok,
    ).toBe(true);
    expect(
      validatePassword('x7Qm'.repeat(40).slice(0, MAX_PASSWORD_LENGTH), { email: EMAIL }).ok,
    ).toBe(true);
  });

  it('rejects passwords longer than the maximum', () => {
    const result = validatePassword('x'.repeat(MAX_PASSWORD_LENGTH + 1), { email: EMAIL });
    expect(result).toMatchObject({ ok: false, reason: 'TOO_LONG' });
  });

  it('rejects entries of the common passwords list, ignoring case', () => {
    expect(validatePassword('PassWord123!', { email: EMAIL })).toMatchObject({
      ok: false,
      reason: 'COMMON',
    });
    expect(validatePassword('1234567890', { email: EMAIL })).toMatchObject({ reason: 'COMMON' });
  });

  it('rejects the local part of the email, ignoring case', () => {
    const result = validatePassword('Juan.Perez', { email: 'juan.perez@example.test' });
    expect(result).toMatchObject({ ok: false, reason: 'SAME_AS_EMAIL' });
  });

  it('returns a Spanish message for every rejection', () => {
    const result = validatePassword('short', { email: EMAIL });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/contraseña/i);
  });

  it('keeps a lowercase, deduplicated list of a few hundred entries', () => {
    expect(COMMON_PASSWORDS.size).toBeGreaterThanOrEqual(200);
    for (const entry of COMMON_PASSWORDS) expect(entry).toBe(entry.toLowerCase());
  });
});
