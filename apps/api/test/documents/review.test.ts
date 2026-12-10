import request from 'supertest';
import type { Logger } from 'pino';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../../src/audit/audit-service.js';
import { scopedPrisma } from '../../src/db/scoped-prisma.js';
import { createReviewService } from '../../src/documents/review-service.js';
import { createTestUser } from '../support/auth-helpers.js';
import { signIn } from '../support/api.js';
import {
  NOW,
  seedCompanyDocument,
  seedEmployeeDocument,
  setupDocuments,
  type DocumentsSetup,
} from '../support/documents.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';

const db = getTestPrisma();

beforeEach(resetDatabase);
afterAll(disconnectTestPrisma);

type Kind = 'employee' | 'company';
const base = (kind: Kind, id: string) => `/api/${kind}-documents/${id}`;

const post = async (
  s: DocumentsSetup,
  user: { email: string },
  url: string,
  body?: Record<string, unknown>,
) => {
  const { auth } = await signIn(s.app, user);
  return request(s.app).post(url).set(auth).send(body);
};

const rowOf = (kind: Kind, id: string) =>
  kind === 'employee'
    ? db.employeeDocument.findUniqueOrThrow({ where: { id } })
    : db.companyDocument.findUniqueOrThrow({ where: { id } });

/** TODAY in Buenos Aires is 2026-12-09 (see support/documents.ts). */
const seed = (s: DocumentsSetup, kind: Kind, options: Parameters<typeof seedCompanyDocument>[1]) =>
  kind === 'employee' ? seedEmployeeDocument(s, options) : seedCompanyDocument(s, options);

/** A review context for `user`, with a (possibly wrapped) scoped client. */
const contextFor = (
  user: { id: string; organizationId: string; email: string },
  role: 'ADMIN' | 'HSE',
  client = scopedPrisma(db, user.organizationId),
) => ({
  db: client,
  actor: {
    id: user.id,
    organizationId: user.organizationId,
    role,
    email: user.email,
    firstName: 'a',
    lastName: 'b',
  },
  client: { ip: '127.0.0.1', userAgent: 'vitest' },
});

/**
 * Forces the worst interleaving for a read-then-write review: two reviewers BOTH get past every
 * read, then the first one writes (and commits), and only then the second one writes. Each
 * reviewer's FIRST write on a document model waits at this gate; reads are never held.
 */
function interleavingGate() {
  let arrivals = 0;
  let bothArrived!: () => void;
  const both = new Promise<void>((resolve) => (bothArrived = resolve));
  let firstWrote!: () => void;
  const first = new Promise<void>((resolve) => (firstWrote = resolve));
  return (turn: 0 | 1) => {
    let used = false;
    return async <T>(write: () => Promise<T>): Promise<T> => {
      if (used) return write();
      used = true;
      arrivals += 1;
      if (arrivals === 2) bothArrived();
      await both;
      if (turn === 1) await first;
      try {
        return await write();
      } finally {
        if (turn === 0) firstWrote();
      }
    };
  };
}

const WRITES = new Set(['update', 'updateMany', 'updateManyAndReturn', 'upsert']);

/** The scoped client, with the writes on document models passing through `gate`. */
function gatedClient(
  organizationId: string,
  gate: <T>(write: () => Promise<T>) => Promise<T>,
): ReturnType<typeof scopedPrisma> {
  const client = scopedPrisma(db, organizationId);
  return new Proxy(client, {
    get(target, prop) {
      const value = target[prop as keyof typeof target];
      if (prop !== 'employeeDocument' && prop !== 'companyDocument') return value;
      return new Proxy(value as object, {
        get(model, method) {
          const fn = (model as Record<string | symbol, unknown>)[method];
          if (typeof fn !== 'function' || !WRITES.has(String(method))) return fn;
          return (...args: unknown[]) =>
            gate(() => (fn as (...a: unknown[]) => Promise<unknown>).apply(model, args));
        },
      });
    },
  });
}

describe.each(['employee', 'company'] as const)('review of %s documents', (kind) => {
  const upper = kind.toUpperCase();

  it('approves a pending document: who and when are recorded, and the action is audited', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, { uploadedById: s.sergio.id });
    const res = await post(s, s.hse, `${base(kind, doc.id)}/approve`);
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({
      id: doc.id,
      status: 'APPROVED',
      reviewedById: s.hse.id,
      reviewedAt: NOW.toISOString(),
      rejectionReason: null,
    });
    const row = await rowOf(kind, doc.id);
    expect(row).toMatchObject({ status: 'APPROVED', reviewedById: s.hse.id, approvedAt: NOW });
    const log = await db.auditLog.findFirstOrThrow({
      where: { action: `${upper}_DOCUMENT_APPROVED` },
    });
    expect(log).toMatchObject({
      actorUserId: s.hse.id,
      entityId: doc.id,
      organizationId: s.admin.organizationId,
    });
    expect(log.after).toMatchObject({
      status: 'APPROVED',
      uploadedById: s.sergio.id,
      selfReview: false,
    });
    expect(log.before).toMatchObject({ status: 'PENDING_REVIEW' });
  });

  it('rejects a pending document with a trimmed reason, stored as text', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, {});
    const reason = '  Foto borrosa <script>alert(1)</script>  ';
    const res = await post(s, s.admin, `${base(kind, doc.id)}/reject`, { reason });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({
      status: 'REJECTED',
      reviewedById: s.admin.id,
      reviewedAt: NOW.toISOString(),
      rejectionReason: 'Foto borrosa <script>alert(1)</script>',
    });
    const log = await db.auditLog.findFirstOrThrow({
      where: { action: `${upper}_DOCUMENT_REJECTED` },
    });
    expect(log.entityId).toBe(doc.id);
    // The free text stays in the row only: the audit trail never copies it.
    expect(JSON.stringify(log)).not.toContain('Foto borrosa');
  });

  it('validates the rejection body strictly (400, nothing changes)', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, {});
    const url = `${base(kind, doc.id)}/reject`;
    for (const body of [
      undefined,
      {},
      { reason: 'ab' },
      { reason: '   ' },
      { reason: 'x'.repeat(501) },
      { reason: 'ok sí', status: 'APPROVED' },
    ]) {
      const res = await post(s, s.admin, url, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect((await rowOf(kind, doc.id)).status).toBe('PENDING_REVIEW');
  });

  it.each(['APPROVED', 'REJECTED', 'EXPIRED'] as const)(
    'answers 409 DOCUMENT_NOT_PENDING_REVIEW for a %s document, on both actions, and leaves it untouched',
    async (status) => {
      const s = await setupDocuments();
      const doc = await seed(s, kind, { status });
      for (const [action, body] of [
        ['approve', undefined],
        ['reject', { reason: 'No sirve' }],
      ] as const) {
        const res = await post(s, s.admin, `${base(kind, doc.id)}/${action}`, body);
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('DOCUMENT_NOT_PENDING_REVIEW');
      }
      const row = await rowOf(kind, doc.id);
      expect(row).toMatchObject({ status, reviewedById: null, rejectionReason: null });
      expect(await db.auditLog.count({ where: { action: { contains: 'DOCUMENT_A' } } })).toBe(0);
    },
  );

  it('cannot un-approve: reject after approve is a 409 and the document stays APPROVED', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, {});
    expect((await post(s, s.admin, `${base(kind, doc.id)}/approve`)).status).toBe(200);
    const again = await post(s, s.hse, `${base(kind, doc.id)}/reject`, { reason: 'Me arrepentí' });
    expect(again.status).toBe(409);
    expect((await rowOf(kind, doc.id)).status).toBe('APPROVED');
  });

  it('refuses to approve a pending document already past its expiry (409 DOCUMENT_EXPIRED)', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, { expiryDate: '2026-12-08' });
    const res = await post(s, s.admin, `${base(kind, doc.id)}/approve`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DOCUMENT_EXPIRED');
    expect((await rowOf(kind, doc.id)).status).toBe('PENDING_REVIEW');
    // Rejecting it is still possible: it never makes the document valid.
    const reject = await post(s, s.admin, `${base(kind, doc.id)}/reject`, { reason: 'Vencido' });
    expect(reject.status).toBe(200);
  });

  it('still approves a document that expires today (valid through its expiry date)', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, { expiryDate: '2026-12-09' });
    const res = await post(s, s.admin, `${base(kind, doc.id)}/approve`);
    expect(res.status).toBe(200);
  });

  it('lets exactly one of two simultaneous reviews win', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, {});
    const [approve, reject] = await Promise.all([
      post(s, s.admin, `${base(kind, doc.id)}/approve`),
      post(s, s.hse, `${base(kind, doc.id)}/reject`, { reason: 'Ilegible' }),
    ]);
    expect([approve.status, reject.status].sort()).toEqual([200, 409]);
    const row = await rowOf(kind, doc.id);
    const winner = approve.status === 200 ? 'APPROVED' : 'REJECTED';
    expect(row.status).toBe(winner);
    expect(await db.auditLog.count({ where: { action: { contains: 'DOCUMENT_A' } } })).toBe(
      winner === 'APPROVED' ? 1 : 0,
    );
  });

  it('lets exactly one win even when both reviewers read before either writes', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, {});
    const gate = interleavingGate();
    const service = createReviewService({
      audit: { record: async () => undefined },
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } as unknown as Logger,
      now: () => NOW,
    });
    const reviewKind = kind === 'employee' ? 'EMPLOYEE' : 'COMPANY';
    const admin = contextFor(s.admin, 'ADMIN', gatedClient(s.admin.organizationId, gate(0)));
    const hse = contextFor(s.hse, 'HSE', gatedClient(s.hse.organizationId, gate(1)));

    const [approve, reject] = await Promise.allSettled([
      service.approve(admin, reviewKind, doc.id),
      service.reject(hse, reviewKind, doc.id, { reason: 'Ilegible' }),
    ]);

    // The first writer wins; the second one, although it saw the document pending, must lose.
    expect(approve.status).toBe('fulfilled');
    expect(reject.status).toBe('rejected');
    expect((reject as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      code: 'DOCUMENT_NOT_PENDING_REVIEW',
    });
    expect(await rowOf(kind, doc.id)).toMatchObject({
      status: 'APPROVED',
      reviewedById: s.admin.id,
      rejectionReason: null,
    });
  });

  it('is denied to SUPERVISOR and VIEWER (403) and needs a session (401)', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, {});
    for (const user of [s.sergio, s.viewer]) {
      for (const action of ['approve', 'reject']) {
        const res = await post(s, user, `${base(kind, doc.id)}/${action}`, { reason: 'No' });
        expect(res.status).toBe(403);
      }
    }
    const anon = await request(s.app).post(`${base(kind, doc.id)}/approve`);
    expect(anon.status).toBe(401);
    expect((await rowOf(kind, doc.id)).status).toBe('PENDING_REVIEW');
  });

  it('answers 404 for unknown ids and for another organization, 400 for a malformed id', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, {});
    const other = await createTestUser(db, { label: 'otra-org' });
    const foreign = await post(s, other, `${base(kind, doc.id)}/approve`);
    expect(foreign.status).toBe(404);
    const unknown = await post(
      s,
      s.admin,
      `${base(kind, '3f2b6d0e-0000-4000-8000-000000000009')}/approve`,
    );
    expect(unknown.status).toBe(404);
    expect({ ...foreign.body.error, requestId: '' }).toEqual({
      ...unknown.body.error,
      requestId: '',
    });
    const bad = await post(s, s.admin, `${base(kind, 'nope')}/approve`);
    expect(bad.status).toBe(400);
    expect((await rowOf(kind, doc.id)).status).toBe('PENDING_REVIEW');
  });

  it('allows self-review and makes it visible in the audit row', async () => {
    const s = await setupDocuments();
    const doc = await seed(s, kind, { uploadedById: s.hse.id });
    const res = await post(s, s.hse, `${base(kind, doc.id)}/approve`);
    expect(res.status).toBe(200);
    const log = await db.auditLog.findFirstOrThrow({
      where: { action: `${upper}_DOCUMENT_APPROVED` },
    });
    expect(log.actorUserId).toBe(s.hse.id);
    expect(log.after).toMatchObject({ uploadedById: s.hse.id, selfReview: true });
  });
});

describe('review of an employee document: medical results', () => {
  it('approves an UNFIT medical result (it records the fact; eligibility needs FIT)', async () => {
    const s = await setupDocuments();
    const doc = await seedEmployeeDocument(s, {
      documentTypeId: s.types.medical.id,
      medicalResult: 'UNFIT',
    });
    const res = await post(s, s.admin, `${base('employee', doc.id)}/approve`);
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({ status: 'APPROVED', medicalResult: 'UNFIT' });
  });
});

describe('the review audit is best-effort', () => {
  it('still answers the review when the audit store fails, logging only name and code', async () => {
    const s = await setupDocuments();
    const doc = await seedEmployeeDocument(s, {});
    const audit: AuditService = {
      async record() {
        throw new Error('audit store unavailable sensitive-detail');
      },
    };
    const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    const service = createReviewService({
      audit,
      logger: logger as unknown as Logger,
      now: () => NOW,
    });
    const result = await service.approve(contextFor(s.admin, 'ADMIN'), 'EMPLOYEE', doc.id);
    expect(result.status).toBe('APPROVED');
    expect((await rowOf('employee', doc.id)).status).toBe('APPROVED');
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('sensitive-detail');
  });
});
