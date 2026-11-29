import type { PrismaClient } from '../../src/db/client.js';

/** Creates an organization with one active user (unscoped: test setup only). */
export async function createOrgWithUser(
  db: PrismaClient,
  label: string,
): Promise<{ organizationId: string; userId: string; email: string }> {
  const email = `${label.toLowerCase()}@example.test`;
  const org = await db.organization.create({
    data: { legalName: `Org ${label} S.A.`, taxId: '30-00000000-0' },
  });
  const user = await db.user.create({
    data: {
      organizationId: org.id,
      email,
      firstName: label,
      lastName: 'Tester',
      role: 'ADMIN',
    },
  });
  return { organizationId: org.id, userId: user.id, email };
}
