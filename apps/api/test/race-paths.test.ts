import type { AuthUser } from '@obrador/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuditService } from '../src/audit/audit-service.js';
import { createRequirementService } from '../src/client-requirements/requirement-service.js';
import { createLogger } from '../src/config/logger.js';
import { scopedPrisma, type ScopedPrisma } from '../src/db/scoped-prisma.js';
import { createEmployeeService } from '../src/employees/employee-service.js';
import { createTestUser } from './support/auth-helpers.js';
import {
  createTestClient,
  createTestDocumentType,
  createTestRequirement,
  dniOfCuil,
  nextCuil,
} from './support/factories.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from './support/test-db.js';

/**
 * Deterministic versions of the races that `Promise.all` over HTTP rarely hits: the scoped client
 * is wrapped so that "the other request" acts exactly between the service's read and its write.
 */

const db = getTestPrisma();
const deps = { audit: createAuditService(db), logger: createLogger('silent') };
const client = { ip: null, userAgent: null };

async function adminContext() {
  const admin = await createTestUser(db, { label: 'ana' });
  const actor: AuthUser = {
    id: admin.id,
    organizationId: admin.organizationId,
    email: admin.email,
    firstName: 'ana',
    lastName: 'Tester',
    role: 'ADMIN',
  };
  return { actor, scoped: scopedPrisma(db, admin.organizationId) };
}

/** Replaces one method of one model of the scoped client, keeping everything else real. */
function withModelMethod(
  scoped: ScopedPrisma,
  model: string,
  method: string,
  impl: (original: (args: unknown) => Promise<unknown>, args: unknown) => Promise<unknown>,
): ScopedPrisma {
  return new Proxy(scoped, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop !== model) return value;
      return new Proxy(value as object, {
        get(modelTarget, modelProp, modelReceiver) {
          const fn = Reflect.get(modelTarget, modelProp, modelReceiver);
          if (modelProp !== method) return fn;
          const original = (args: unknown) =>
            (fn as (a: unknown) => Promise<unknown>).call(modelTarget, args);
          return (args: unknown) => impl(original, args);
        },
      });
    },
  });
}

describe('race paths', () => {
  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('a requirement removed by another request between the read and the delete is a 404', async () => {
    const { actor, scoped } = await adminContext();
    const org = { organizationId: actor.organizationId };
    const owner = await createTestClient(db, org);
    const type = await createTestDocumentType(db, org);
    await createTestRequirement(db, { ...org, clientId: owner.id, documentTypeId: type.id });
    // The "other request" deletes the row right before this one writes.
    const racing = (original: (args: unknown) => Promise<unknown>, args: unknown) =>
      db.clientRequirement.deleteMany({}).then(() => original(args));
    const raced = withModelMethod(
      withModelMethod(scoped, 'clientRequirement', 'delete', racing),
      'clientRequirement',
      'deleteMany',
      racing,
    );

    const service = createRequirementService(deps);
    await expect(
      service.remove({ db: raced, actor, client }, owner.id, type.id),
    ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    expect(await db.auditLog.count({ where: { action: 'CLIENT_REQUIREMENT_REMOVED' } })).toBe(0);
  });

  it('a unique violation whose conflicting row cannot be found again is a generic 409 CONFLICT', async () => {
    const { actor, scoped } = await adminContext();
    const raced = withModelMethod(scoped, 'employee', 'create', async () => {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    });
    const cuil = nextCuil();

    const service = createEmployeeService(deps);
    await expect(
      service.create(
        { db: raced, actor, client },
        {
          fileNumber: 'L-1',
          firstName: 'Juan',
          lastName: 'Pérez',
          dni: dniOfCuil(cuil),
          cuil,
          category: 'Oficial',
          position: 'Soldador',
          hireDate: '2026-03-15',
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });
  });
});
