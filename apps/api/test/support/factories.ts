import type { PrismaClient } from '../../src/db/client.js';

let taxIdCounter = 0;
/** A distinct, well-formed (fictitious) CUIT per call: Organization.taxId is unique. */
export const nextTaxId = (): string => `30-${String(++taxIdCounter).padStart(8, '0')}-0`;

/** Creates an organization with one active user (unscoped: test setup only). */
export async function createOrgWithUser(
  db: PrismaClient,
  label: string,
): Promise<{ organizationId: string; userId: string; email: string }> {
  const email = `${label.toLowerCase()}@example.test`;
  const org = await db.organization.create({
    data: { legalName: `Org ${label} S.A.`, taxId: nextTaxId() },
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
