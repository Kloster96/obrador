import argon2 from 'argon2';

export type HashProfile = 'production' | 'test';

/**
 * argon2id parameters.
 * - production: OWASP minimum recommendation (19 MiB, 2 passes, 1 lane).
 * - test: deliberately weak (1 MiB, 1 pass) so integration tests that hash dozens of passwords
 *   stay fast. It is selected from NODE_ENV in the composition root and is never used otherwise.
 */
const PARAMETERS: Record<
  HashProfile,
  { memoryCost: number; timeCost: number; parallelism: number }
> = {
  production: { memoryCost: 19_456, timeCost: 2, parallelism: 1 },
  test: { memoryCost: 1024, timeCost: 1, parallelism: 1 },
};

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /** False for a wrong password and also for a malformed stored hash (never throws). */
  verify(hash: string, password: string): Promise<boolean>;
  /**
   * Spends the same time as a real verification and always returns false. Used when the user
   * does not exist, so response time does not reveal which emails are registered.
   */
  verifyDummy(password: string): Promise<boolean>;
}

export const hashProfileFor = (nodeEnv: string): HashProfile =>
  nodeEnv === 'test' ? 'test' : 'production';

export function createPasswordHasher(profile: HashProfile): PasswordHasher {
  const options = { type: argon2.argon2id as 2, ...PARAMETERS[profile] };
  // Computed once, lazily, with the SAME parameters as real hashes.
  let dummyHash: Promise<string> | undefined;

  const verify = async (hash: string, password: string): Promise<boolean> => {
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  };

  return {
    hash: (password) => argon2.hash(password, options),
    verify,
    async verifyDummy(password) {
      dummyHash ??= argon2.hash('dummy-password-for-timing-only', options);
      await verify(await dummyHash, password);
      return false;
    },
  };
}
