import type { Express } from 'express';
import request from 'supertest';
import { createTestUser } from './auth-helpers.js';
import { buildTestEnv, signIn, type TestAppOptions } from './api.js';
import { createTestDocumentType, createTestEmployee } from './factories.js';
import { getTestPrisma } from './test-db.js';

const db = getTestPrisma();

/** 02:30 UTC of Dec 10 is still Dec 9, 23:30, in Buenos Aires (the default org time zone). */
export const NOW = new Date('2026-12-10T02:30:00Z');
export const TODAY_BA = '2026-12-09';

/** One organization with every role, two crews, and one document type of each kind. */
export async function setupDocuments(options: TestAppOptions = {}) {
  const env = buildTestEnv({ now: () => NOW, ...options });
  const admin = await createTestUser(db, { label: 'admin' });
  const org = { organizationId: admin.organizationId };
  const hse = await createTestUser(db, { label: 'hse', role: 'HSE', ...org });
  const sergio = await createTestUser(db, { label: 'sergio', role: 'SUPERVISOR', ...org });
  const silvia = await createTestUser(db, { label: 'silvia', role: 'SUPERVISOR', ...org });
  const viewer = await createTestUser(db, { label: 'viewer', role: 'VIEWER', ...org });
  const mine = await createTestEmployee(db, { ...org, supervisorId: sergio.id });
  const hers = await createTestEmployee(db, { ...org, supervisorId: silvia.id });
  const types = {
    /** Reviewed, 365 days of validity. */
    art: await createTestDocumentType(db, {
      ...org,
      name: 'Seguro ART',
      defaultValidityDays: 365,
    }),
    /** No review needed, 30 days of validity. */
    course: await createTestDocumentType(db, {
      ...org,
      name: 'Curso de altura',
      defaultValidityDays: 30,
      requiresReview: false,
    }),
    /** No fixed validity: the expiry is mandatory. */
    license: await createTestDocumentType(db, { ...org, name: 'Licencia de conducir' }),
    medical: await createTestDocumentType(db, {
      ...org,
      name: 'Apto médico',
      isMedical: true,
      defaultValidityDays: 365,
    }),
    company: await createTestDocumentType(db, {
      ...org,
      name: 'Póliza de la empresa',
      scope: 'COMPANY',
      defaultValidityDays: 365,
      requiresReview: false,
    }),
  };
  return { ...env, admin, hse, sergio, silvia, viewer, mine, hers, types, org };
}

export type DocumentsSetup = Awaited<ReturnType<typeof setupDocuments>>;

interface UploadOptions {
  file?: { buffer: Buffer; filename?: string; contentType?: string } | null;
  fields: Record<string, string>;
}

/** POST a multipart upload as `user`. */
export async function upload(
  app: Express,
  user: { email: string },
  path: string,
  { file, fields }: UploadOptions,
) {
  const { auth } = await signIn(app, user);
  let req = request(app).post(path).set(auth);
  for (const [name, value] of Object.entries(fields)) req = req.field(name, value);
  if (file) {
    req = req.attach('file', file.buffer, {
      filename: file.filename ?? 'scan.pdf',
      contentType: file.contentType ?? 'application/pdf',
    });
  }
  return req;
}

type SeedStatus = 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'EXPIRED';

interface SeedOptions {
  status?: SeedStatus;
  issueDate?: string;
  expiryDate?: string;
  uploadedById?: string;
  createdAt?: Date;
  /** Defaults to a past instant for APPROVED rows (the DB CHECK requires one); null forces none. */
  approvedAt?: Date | null;
  organizationId?: string;
  documentTypeId?: string;
}

const dbDate = (value: string) => new Date(`${value}T00:00:00.000Z`);

/** The DB CHECK demands approvedAt on APPROVED rows: seed one unless the test chose its own. */
const approvedAtOf = (options: SeedOptions): Date | null =>
  options.approvedAt !== undefined
    ? options.approvedAt
    : (options.status ?? 'PENDING_REVIEW') === 'APPROVED'
      ? new Date('2026-12-01T12:00:00Z')
      : null;

/** An employee document written straight to the database (any status, any date). No file. */
export function seedEmployeeDocument(
  s: Pick<DocumentsSetup, 'admin' | 'mine' | 'types'>,
  options: SeedOptions & { employeeId?: string; medicalResult?: 'FIT' | 'UNFIT' } = {},
) {
  return db.employeeDocument.create({
    data: {
      organizationId: options.organizationId ?? s.admin.organizationId,
      employeeId: options.employeeId ?? s.mine.id,
      documentTypeId: options.documentTypeId ?? s.types.art.id,
      issueDate: dbDate(options.issueDate ?? '2026-12-01'),
      expiryDate: dbDate(options.expiryDate ?? '2027-12-01'),
      status: options.status ?? 'PENDING_REVIEW',
      uploadedById: options.uploadedById ?? s.admin.id,
      medicalResult: options.medicalResult ?? null,
      approvedAt: approvedAtOf(options),
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    },
  });
}

/** A company document written straight to the database. */
export function seedCompanyDocument(
  s: Pick<DocumentsSetup, 'admin' | 'types'>,
  options: SeedOptions = {},
) {
  return db.companyDocument.create({
    data: {
      organizationId: options.organizationId ?? s.admin.organizationId,
      documentTypeId: options.documentTypeId ?? s.types.company.id,
      issueDate: dbDate(options.issueDate ?? '2026-12-01'),
      expiryDate: dbDate(options.expiryDate ?? '2027-12-01'),
      status: options.status ?? 'PENDING_REVIEW',
      uploadedById: options.uploadedById ?? s.admin.id,
      approvedAt: approvedAtOf(options),
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    },
  });
}
