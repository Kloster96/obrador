import type { PrismaClient } from '../../src/db/client.js';
import { createPasswordHasher } from '../../src/auth/password-hasher.js';
import { nextTaxId } from './factories.js';

/** Light argon2 parameters: hashing in tests must stay fast. */
export const testHasher = createPasswordHasher('test');

export const TEST_PASSWORD = 'correct horse battery staple';

export interface TestUser {
  id: string;
  organizationId: string;
  email: string;
  password: string;
  role: 'ADMIN' | 'HSE' | 'SUPERVISOR' | 'VIEWER';
}

/** Creates an organization (or reuses organizationId) and a user with a known password. */
export async function createTestUser(
  db: PrismaClient,
  options: {
    label: string;
    role?: TestUser['role'];
    organizationId?: string;
    isActive?: boolean;
    password?: string | null;
  },
): Promise<TestUser> {
  const password = options.password === undefined ? TEST_PASSWORD : options.password;
  const organizationId =
    options.organizationId ??
    (
      await db.organization.create({
        data: { legalName: `Org ${options.label} S.A.`, taxId: nextTaxId() },
      })
    ).id;
  const email = `${options.label.toLowerCase()}@example.test`;
  const user = await db.user.create({
    data: {
      organizationId,
      email,
      firstName: options.label,
      lastName: 'Tester',
      role: options.role ?? 'ADMIN',
      isActive: options.isActive ?? true,
      passwordHash: password === null ? null : await testHasher.hash(password),
    },
  });
  return {
    id: user.id,
    organizationId,
    email,
    password: password ?? '',
    role: user.role,
  };
}
