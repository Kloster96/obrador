import { describe, expect, it } from 'vitest';
import { createPasswordHasher } from '../../src/auth/password-hasher.js';

describe('password hasher (argon2id)', () => {
  const hasher = createPasswordHasher('test');

  it('hashes with argon2id and verifies the right password only', async () => {
    const hash = await hasher.hash('correct horse battery');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await hasher.verify(hash, 'correct horse battery')).toBe(true);
    expect(await hasher.verify(hash, 'wrong horse battery')).toBe(false);
  });

  it('salts every hash', async () => {
    expect(await hasher.hash('same password 1')).not.toBe(await hasher.hash('same password 1'));
  });

  it('returns false (does not throw) for a malformed stored hash', async () => {
    expect(await hasher.verify('not-a-hash', 'whatever')).toBe(false);
  });

  it('burns a verification for unknown users without ever succeeding', async () => {
    expect(await hasher.verifyDummy('anything at all')).toBe(false);
  });

  it('uses stronger parameters outside tests', async () => {
    const production = createPasswordHasher('production');
    const hash = await production.hash('correct horse battery');
    expect(hash).toContain('m=19456,t=2,p=1');
  });
});
