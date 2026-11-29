import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * UNSCOPED Prisma client. It sees every organization.
 * Business code must never import this module: it receives a scopedPrisma(organizationId)
 * from the request context. Allowed callers are listed in test/unscoped-client-guard.test.ts.
 */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
}

export type { PrismaClient };
