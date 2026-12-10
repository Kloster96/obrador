import type { Logger } from 'pino';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuditService, type AuditService } from '../../src/audit/audit-service.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createExpiryJob } from '../../src/documents/expiry-job.js';
import { createTestUser } from '../support/auth-helpers.js';
import { createTestDocumentType, createTestEmployee } from '../support/factories.js';
import { seedCompanyDocument, seedEmployeeDocument, setupDocuments } from '../support/documents.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

const HOUR = 60 * 60 * 1000;

/** What server.ts injects: the job itself never holds the unscoped client. */
const realDeps = {
  listOrganizations: () => db.organization.findMany({ select: { id: true, timezone: true } }),
  scopeFor: (organizationId: string) => scopedPrisma(db, organizationId),
};

function build(overrides: { audit?: AuditService } = {}) {
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const job = createExpiryJob({
    ...realDeps,
    audit: overrides.audit ?? createAuditService(db),
    logger: logger as unknown as Logger,
  });
  return { job, logger };
}

const statusOf = async (id: string) =>
  (await db.employeeDocument.findUniqueOrThrow({ where: { id } })).status;
const companyStatusOf = async (id: string) =>
  (await db.companyDocument.findUniqueOrThrow({ where: { id } })).status;

describe('markExpiredDocuments: a document is valid THROUGH its expiry date', () => {
  it('keeps a document expiring today alive at 23:59:59 in Buenos Aires and expires it at 00:00', async () => {
    const s = await setupDocuments();
    const doc = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-09' });
    const company = await seedCompanyDocument(s, { status: 'APPROVED', expiryDate: '2026-12-09' });
    const { job } = build();

    // 23:59:59 ART on Dec 9 is 02:59:59Z on Dec 10.
    const before = await job.markExpiredDocuments(new Date('2026-12-10T02:59:59Z'));
    expect(before).toMatchObject({ expiredEmployeeDocuments: 0, expiredCompanyDocuments: 0 });
    expect(await statusOf(doc.id)).toBe('APPROVED');
    expect(await companyStatusOf(company.id)).toBe('APPROVED');

    // 00:00:00 ART on Dec 10 is 03:00:00Z.
    const after = await job.markExpiredDocuments(new Date('2026-12-10T03:00:00Z'));
    expect(after).toMatchObject({ expiredEmployeeDocuments: 1, expiredCompanyDocuments: 1 });
    expect(await statusOf(doc.id)).toBe('EXPIRED');
    expect(await companyStatusOf(company.id)).toBe('EXPIRED');
  });

  it('follows the time zone of each organization (Tokyo is 12 hours ahead of Buenos Aires)', async () => {
    const s = await setupDocuments();
    await db.organization.update({
      where: { id: s.admin.organizationId },
      data: { timezone: 'Asia/Tokyo' },
    });
    const doc = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-09' });
    const { job } = build();

    // 14:59:59Z is still Dec 9 in Tokyo (23:59:59 JST); 15:00:00Z is Dec 10.
    await job.markExpiredDocuments(new Date('2026-12-09T14:59:59Z'));
    expect(await statusOf(doc.id)).toBe('APPROVED');
    await job.markExpiredDocuments(new Date('2026-12-09T15:00:00Z'));
    expect(await statusOf(doc.id)).toBe('EXPIRED');
  });

  it('expires APPROVED and PENDING_REVIEW documents and touches nothing else', async () => {
    const s = await setupDocuments();
    const past = { expiryDate: '2026-12-01' };
    const approved = await seedEmployeeDocument(s, { ...past, status: 'APPROVED' });
    const pending = await seedEmployeeDocument(s, { ...past, status: 'PENDING_REVIEW' });
    const rejected = await db.employeeDocument.update({
      where: { id: (await seedEmployeeDocument(s, past)).id },
      data: { status: 'REJECTED', rejectionReason: 'Ilegible', reviewedById: s.hse.id },
    });
    const already = await seedEmployeeDocument(s, { ...past, status: 'EXPIRED' });
    const future = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-10' });
    const companyPending = await seedCompanyDocument(s, { ...past, status: 'PENDING_REVIEW' });
    const companyRejected = await seedCompanyDocument(s, { ...past, status: 'REJECTED' });
    const { job } = build();

    const result = await job.markExpiredDocuments(new Date('2026-12-10T12:00:00Z'));

    expect(result).toMatchObject({ expiredEmployeeDocuments: 2, expiredCompanyDocuments: 1 });
    expect(await statusOf(approved.id)).toBe('EXPIRED');
    expect(await statusOf(pending.id)).toBe('EXPIRED');
    expect(await statusOf(rejected.id)).toBe('REJECTED');
    expect(await statusOf(already.id)).toBe('EXPIRED');
    expect(await statusOf(future.id)).toBe('APPROVED');
    expect(await companyStatusOf(companyPending.id)).toBe('EXPIRED');
    expect(await companyStatusOf(companyRejected.id)).toBe('REJECTED');
    // A rejected document keeps its review trail.
    const row = await db.employeeDocument.findUniqueOrThrow({ where: { id: rejected.id } });
    expect(row).toMatchObject({ rejectionReason: 'Ilegible', reviewedById: s.hse.id });
  });

  it('is idempotent: a second run changes nothing and writes no second audit row', async () => {
    const s = await setupDocuments();
    await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-01' });
    const { job } = build();
    const now = new Date('2026-12-10T12:00:00Z');

    const first = await job.markExpiredDocuments(now);
    const second = await job.markExpiredDocuments(now);

    expect(first.expiredEmployeeDocuments).toBe(1);
    expect(second).toMatchObject({ expiredEmployeeDocuments: 0, expiredCompanyDocuments: 0 });
    expect(await db.auditLog.count({ where: { action: 'DOCUMENTS_EXPIRED' } })).toBe(1);
  });

  it('keeps organizations independent: one expires while the other (earlier zone) does not', async () => {
    const a = await setupDocuments();
    const b = await createTestUser(db, { label: 'tokio' });
    await db.organization.update({
      where: { id: b.organizationId },
      data: { timezone: 'Asia/Tokyo' },
    });
    const type = await createTestDocumentType(db, {
      organizationId: b.organizationId,
      defaultValidityDays: 30,
    });
    const docA = await seedEmployeeDocument(a, { status: 'APPROVED', expiryDate: '2026-12-09' });
    const employeeB = await createTestEmployee(db, { organizationId: b.organizationId });
    const docB = await db.employeeDocument.create({
      data: {
        organizationId: b.organizationId,
        employeeId: employeeB.id,
        documentTypeId: type.id,
        issueDate: new Date('2026-11-01T00:00:00Z'),
        expiryDate: new Date('2026-12-09T00:00:00Z'),
        status: 'APPROVED',
        approvedAt: new Date('2026-11-01T12:00:00Z'),
        uploadedById: b.id,
      },
    });
    const { job } = build();

    // 16:00Z of Dec 9: Dec 10 in Tokyo, still Dec 9 (13:00) in Buenos Aires.
    const result = await job.markExpiredDocuments(new Date('2026-12-09T16:00:00Z'));

    expect(result).toMatchObject({ organizations: 2, expiredEmployeeDocuments: 1 });
    expect(await statusOf(docA.id)).toBe('APPROVED');
    expect(await statusOf(docB.id)).toBe('EXPIRED');
    const audit = await db.auditLog.findMany({ where: { action: 'DOCUMENTS_EXPIRED' } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ organizationId: b.organizationId, actorUserId: null });
  });

  it('keeps going when one organization fails, and reports it without personal data', async () => {
    const a = await setupDocuments();
    const broken = await createTestUser(db, { label: 'rota' });
    await db.organization.update({
      where: { id: broken.organizationId },
      data: { timezone: 'Mars/Olympus_Mons' },
    });
    const doc = await seedEmployeeDocument(a, { status: 'APPROVED', expiryDate: '2026-12-01' });
    const { job, logger } = build();

    const result = await job.markExpiredDocuments(new Date('2026-12-10T12:00:00Z'));

    expect(result).toMatchObject({ organizations: 2, failedOrganizations: 1 });
    expect(result.expiredEmployeeDocuments).toBe(1);
    expect(await statusOf(doc.id)).toBe('EXPIRED');
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('Mars');
  });

  it('writes one audit row per organization with the counts, and none when nothing expired', async () => {
    const s = await setupDocuments();
    await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-01' });
    await seedEmployeeDocument(s, { status: 'PENDING_REVIEW', expiryDate: '2026-12-02' });
    await seedCompanyDocument(s, { status: 'APPROVED', expiryDate: '2026-12-03' });
    const { job } = build();

    await job.markExpiredDocuments(new Date('2026-12-10T12:00:00Z'));

    const log = await db.auditLog.findFirstOrThrow({ where: { action: 'DOCUMENTS_EXPIRED' } });
    expect(log).toMatchObject({
      organizationId: s.admin.organizationId,
      entityType: 'Organization',
      entityId: s.admin.organizationId,
      actorUserId: null,
    });
    expect(log.after).toMatchObject({
      expiredEmployeeDocuments: 2,
      expiredCompanyDocuments: 1,
      today: '2026-12-10',
    });
    await job.markExpiredDocuments(new Date('2026-12-11T12:00:00Z'));
    expect(await db.auditLog.count({ where: { action: 'DOCUMENTS_EXPIRED' } })).toBe(1);
  });

  it('is best-effort about its audit: a failing audit store never undoes or hides the expiry', async () => {
    const s = await setupDocuments();
    const doc = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-01' });
    const audit: AuditService = {
      async record() {
        throw new Error('audit store unavailable');
      },
    };
    const { job, logger } = build({ audit });

    const result = await job.markExpiredDocuments(new Date('2026-12-10T12:00:00Z'));

    expect(result).toMatchObject({ expiredEmployeeDocuments: 1, failedOrganizations: 0 });
    expect(await statusOf(doc.id)).toBe('EXPIRED');
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('injected organization access', () => {
  it('works only through the injected functions: visits each listed organization with its own scoped client', async () => {
    const s = await setupDocuments();
    const doc = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-01' });
    const scoped: string[] = [];
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    const job = createExpiryJob({
      listOrganizations: async () => [
        { id: s.admin.organizationId, timezone: 'America/Argentina/Buenos_Aires' },
      ],
      scopeFor: (organizationId) => {
        scoped.push(organizationId);
        return scopedPrisma(db, organizationId);
      },
      audit: createAuditService(db),
      logger: logger as unknown as Logger,
    });

    const result = await job.markExpiredDocuments(new Date('2026-12-10T12:00:00Z'));

    expect(result).toMatchObject({ organizations: 1, expiredEmployeeDocuments: 1 });
    expect(scoped).toEqual([s.admin.organizationId]);
    expect(await statusOf(doc.id)).toBe('EXPIRED');
  });
});

describe('runIfDue: at most once an hour, never twice in parallel', () => {
  it('runs on the first call, skips within the hour and runs again after it', async () => {
    const s = await setupDocuments();
    const doc = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-01' });
    let clock = new Date('2026-12-10T12:00:00Z');
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    const job = createExpiryJob({
      ...realDeps,
      audit: createAuditService(db),
      logger: logger as unknown as Logger,
      now: () => clock,
    });

    await job.runIfDue();
    expect(await statusOf(doc.id)).toBe('EXPIRED');

    const second = await seedEmployeeDocument(s, { status: 'APPROVED', expiryDate: '2026-12-02' });
    clock = new Date(clock.getTime() + HOUR - 1);
    await job.runIfDue();
    expect(await statusOf(second.id)).toBe('APPROVED');

    clock = new Date(clock.getTime() + 1);
    await job.runIfDue();
    expect(await statusOf(second.id)).toBe('EXPIRED');
  });

  it('never rejects: a failing run is reported and retried next hour', async () => {
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    const job = createExpiryJob({
      listOrganizations: () =>
        Promise.reject(Object.assign(new Error('db down'), { code: 'P1001' })),
      scopeFor: realDeps.scopeFor,
      audit: { record: async () => undefined },
      logger: logger as unknown as Logger,
    });
    await expect(job.runIfDue()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
