import { normalizeCuil, normalizeCuit } from '@obrador/shared';
import type { PrismaClient } from '../../src/db/client.js';

let taxIdCounter = 0;
/**
 * A distinct, VALID (check digit) fictitious CUIT per call: Organization.taxId is unique. The check
 * digit comes from the production normalizer; a number without one (remainder 10) is skipped.
 */
export function nextTaxId(): string {
  for (;;) {
    const body = String(++taxIdCounter).padStart(8, '0');
    for (let check = 0; check <= 9; check++) {
      const candidate = normalizeCuit(`30-${body}-${check}`);
      if (candidate) return candidate;
    }
  }
}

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

let cuilCounter = 0;
/**
 * A distinct, VALID (check digit) fictitious CUIL per call: Employee.cuil is validated and unique.
 * The check digit comes from the production normalizer, so the helper cannot drift from it.
 */
export function nextCuil(): string {
  const body = String(10_000_000 + ++cuilCounter);
  for (const prefix of ['20', '27', '23']) {
    for (let check = 0; check <= 9; check++) {
      const candidate = normalizeCuil(`${prefix}-${body}-${check}`);
      if (candidate) return candidate;
    }
  }
  throw new Error('no valid CUIL for the generated body');
}

/** The DNI embedded in a CUIL produced by nextCuil (digits 3 to 10). */
export const dniOfCuil = (cuil: string): string => cuil.slice(3, 11);

let employeeCounter = 0;

/** Creates an employee directly in the database (unscoped: test setup only). */
export async function createTestEmployee(
  db: PrismaClient,
  options: {
    organizationId: string;
    supervisorId?: string | null;
    active?: boolean;
    firstName?: string;
    lastName?: string;
    fileNumber?: string;
  },
) {
  const n = ++employeeCounter;
  const cuil = nextCuil();
  return db.employee.create({
    data: {
      organizationId: options.organizationId,
      fileNumber: options.fileNumber ?? `L-${String(n).padStart(4, '0')}`,
      firstName: options.firstName ?? `Nombre${n}`,
      lastName: options.lastName ?? `Apellido${n}`,
      dni: dniOfCuil(cuil),
      cuil,
      category: 'Oficial',
      position: 'Soldador',
      hireDate: new Date('2026-03-15'),
      active: options.active ?? true,
      supervisorId: options.supervisorId ?? null,
    },
  });
}

let clientCounter = 0;

/** Creates a client directly in the database (unscoped: test setup only). */
export async function createTestClient(
  db: PrismaClient,
  options: { organizationId: string; name?: string; active?: boolean },
) {
  const n = ++clientCounter;
  return db.client.create({
    data: {
      organizationId: options.organizationId,
      name: options.name ?? `Cliente ${n}`,
      taxId: nextTaxId(),
      active: options.active ?? true,
    },
  });
}

let documentTypeCounter = 0;

/** Creates a document type directly in the database (unscoped: test setup only). */
export async function createTestDocumentType(
  db: PrismaClient,
  options: {
    organizationId: string;
    name?: string;
    scope?: 'EMPLOYEE' | 'COMPANY';
    active?: boolean;
    isMedical?: boolean;
    mandatoryForAll?: boolean;
    requiresReview?: boolean;
    /** Omit for a type with no fixed validity (the expiry is then required on upload). */
    defaultValidityDays?: number;
  },
) {
  const n = ++documentTypeCounter;
  return db.documentType.create({
    data: {
      organizationId: options.organizationId,
      name: options.name ?? `Tipo ${n}`,
      scope: options.scope ?? 'EMPLOYEE',
      active: options.active ?? true,
      isMedical: options.isMedical ?? false,
      mandatoryForAll: options.mandatoryForAll ?? false,
      ...(options.requiresReview === undefined ? {} : { requiresReview: options.requiresReview }),
      ...(options.defaultValidityDays === undefined
        ? {}
        : { defaultValidityDays: options.defaultValidityDays }),
    },
  });
}

/** Creates a client requirement directly in the database (unscoped: test setup only). */
export const createTestRequirement = (
  db: PrismaClient,
  options: { organizationId: string; clientId: string; documentTypeId: string },
) => db.clientRequirement.create({ data: options });
