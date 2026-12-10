import {
  buildPageMeta,
  type DocumentKind,
  type DocumentStatus,
  type ExpiringDocumentsQuery,
  type MedicalResult,
  type PendingReviewQuery,
  type ReviewQueueItemDto,
  type ReviewQueueResponse,
} from '@obrador/shared';
import { addDays, todayInTimeZone } from '../time/today-in-time-zone.js';
import { bestCurrentDocuments } from './current-documents.js';
import type { DocumentContext } from './document-service.js';

/**
 * The reviewers' work queues: what waits for review, and what is about to expire (or did).
 *
 * One KIND per request (employee or company documents): the two live in different tables and a
 * merged, correctly paginated list would need a UNION (raw SQL, forbidden) or fetching everything
 * to sort in memory. Two lists keep each page exact and cheap; the client asks for both.
 *
 * Every query goes through the scoped client, one model per call (no `include`): the page of
 * documents first, then the document types, employees and uploaders it mentions, by id. Only ids,
 * names and file numbers leave: never DNI or CUIL (docs/reglas-de-negocio.md, supuesto 18).
 */

export interface QueueService {
  pendingReview(ctx: DocumentContext, query: PendingReviewQuery): Promise<ReviewQueueResponse>;
  expiring(ctx: DocumentContext, query: ExpiringDocumentsQuery): Promise<ReviewQueueResponse>;
}

export interface QueueServiceDeps {
  now: () => Date;
}

interface QueueRow {
  id: string;
  employeeId?: string;
  documentTypeId: string;
  fileKey: string | null;
  medicalResult?: MedicalResult | null;
  issueDate: Date;
  expiryDate: Date;
  status: DocumentStatus;
  uploadedById: string;
  createdAt: Date;
}

const toDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
const isoDate = (date: Date): string => date.toISOString().slice(0, 10);
const DAY_MS = 24 * 60 * 60 * 1000;
const fullName = (person: { firstName: string; lastName: string }) =>
  `${person.firstName} ${person.lastName}`;

export function createQueueService({ now }: QueueServiceDeps): QueueService {
  async function todayOf({ db, actor }: DocumentContext): Promise<string> {
    const organization = await db.organization.findUniqueOrThrow({
      where: { id: actor.organizationId },
    });
    return todayInTimeZone(organization.timezone, now());
  }

  /** One page of rows of the right model, plus the total. */
  async function pageOf(
    { db }: DocumentContext,
    kind: DocumentKind,
    args: {
      where: Record<string, unknown>;
      orderBy: Record<string, 'asc'>[];
      page: number;
      limit: number;
    },
  ): Promise<{ rows: QueueRow[]; total: number }> {
    const { where, orderBy, page, limit } = args;
    const paging = { where, orderBy, skip: (page - 1) * limit, take: limit };
    const [rows, total] =
      kind === 'EMPLOYEE'
        ? await Promise.all([
            db.employeeDocument.findMany(paging),
            db.employeeDocument.count({ where }),
          ])
        : await Promise.all([
            db.companyDocument.findMany(paging),
            db.companyDocument.count({ where }),
          ]);
    return { rows: rows as QueueRow[], total };
  }

  /**
   * Prisma `where` that drops the superseded documents of one kind (see current-documents.ts).
   * Pagination stays exact because the filter runs in the database, inside the same `where` as
   * `findMany` and `count`: first the currently valid documents are read (scalars only), the best
   * one per employee and type is picked in memory, and each group becomes one condition
   * `NOT (same employee, same type, expiry before the best one)`. No raw SQL, no relation.
   * Size: one condition per employee and type with a valid document (three bind parameters each),
   * far below PostgreSQL's limit for the expected scale (hundreds of employees, tens of types).
   */
  async function notSuperseded(
    { db }: DocumentContext,
    kind: DocumentKind,
    today: string,
  ): Promise<Record<string, unknown> | null> {
    const validWhere = { status: 'APPROVED' as const, expiryDate: { gte: toDbDate(today) } };
    const valid =
      kind === 'EMPLOYEE'
        ? await db.employeeDocument.findMany({
            where: validWhere,
            select: {
              id: true,
              employeeId: true,
              documentTypeId: true,
              status: true,
              expiryDate: true,
            },
          })
        : (
            await db.companyDocument.findMany({
              where: validWhere,
              select: { id: true, documentTypeId: true, status: true, expiryDate: true },
            })
          ).map((row) => ({ ...row, employeeId: null }));
    const best = bestCurrentDocuments(
      valid.map((row) => ({ ...row, expiryDate: isoDate(row.expiryDate) })),
      today,
    );
    if (best.size === 0) return null;
    return {
      NOT: {
        OR: [...best.values()].map((doc) => ({
          ...(kind === 'EMPLOYEE' ? { employeeId: doc.employeeId } : {}),
          documentTypeId: doc.documentTypeId,
          expiryDate: { lt: toDbDate(doc.expiryDate) },
        })),
      },
    };
  }

  async function toItems(
    { db }: DocumentContext,
    kind: DocumentKind,
    rows: QueueRow[],
    today: string,
  ): Promise<ReviewQueueItemDto[]> {
    const unique = (values: (string | undefined)[]) => [
      ...new Set(values.filter((v): v is string => v !== undefined)),
    ];
    const typeIds = unique(rows.map((row) => row.documentTypeId));
    const employeeIds = unique(rows.map((row) => row.employeeId));
    const userIds = unique(rows.map((row) => row.uploadedById));
    const [types, employees, users] = await Promise.all([
      db.documentType.findMany({
        where: { id: { in: typeIds } },
        select: { id: true, name: true },
      }),
      kind === 'EMPLOYEE'
        ? db.employee.findMany({
            where: { id: { in: employeeIds } },
            select: { id: true, fileNumber: true, firstName: true, lastName: true },
          })
        : Promise.resolve([]),
      db.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, firstName: true, lastName: true },
      }),
    ]);
    const typeById = new Map(types.map((t) => [t.id, t.name]));
    const employeeById = new Map(employees.map((e) => [e.id, e]));
    const userById = new Map(users.map((u) => [u.id, u]));
    const todayMs = toDbDate(today).getTime();

    return rows.map((row) => {
      const employee = row.employeeId === undefined ? undefined : employeeById.get(row.employeeId);
      const uploader = userById.get(row.uploadedById);
      return {
        kind,
        id: row.id,
        documentTypeId: row.documentTypeId,
        documentTypeName: typeById.get(row.documentTypeId) ?? '',
        employeeId: row.employeeId ?? null,
        employeeFileNumber: employee?.fileNumber ?? null,
        employeeName: employee ? fullName(employee) : null,
        hasFile: row.fileKey !== null,
        medicalResult: row.medicalResult ?? null,
        issueDate: isoDate(row.issueDate),
        expiryDate: isoDate(row.expiryDate),
        status: row.status,
        daysToExpiry: Math.round((row.expiryDate.getTime() - todayMs) / DAY_MS),
        uploadedAt: row.createdAt.toISOString(),
        uploadedById: row.uploadedById,
        uploadedByName: uploader ? fullName(uploader) : '',
      };
    });
  }

  return {
    async pendingReview(ctx, query) {
      const today = await todayOf(ctx);
      const { rows, total } = await pageOf(ctx, query.kind, {
        // A pending document already past its date cannot be approved (409 DOCUMENT_EXPIRED): it is
        // left out and the expiry job sweeps it to EXPIRED within the hour.
        where: { status: 'PENDING_REVIEW', expiryDate: { gte: toDbDate(today) } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        page: query.page,
        limit: query.limit,
      });
      return {
        data: await toItems(ctx, query.kind, rows, today),
        meta: buildPageMeta(query, total),
      };
    },

    async expiring(ctx, query) {
      const today = await todayOf(ctx);
      // APPROVED up to `days` ahead. That includes the ones whose date already passed but the job
      // has not swept yet (expired in practice); EXPIRED ones are added on request (the default).
      const aboutToExpire = {
        status: 'APPROVED',
        expiryDate: { lte: toDbDate(addDays(today, query.days)) },
      };
      const inWindow = query.includeExpired
        ? { OR: [aboutToExpire, { status: 'EXPIRED' }] }
        : aboutToExpire;
      const exclusion = query.includeSuperseded
        ? null
        : await notSuperseded(ctx, query.kind, today);
      const where = exclusion ? { AND: [inWindow, exclusion] } : inWindow;
      const { rows, total } = await pageOf(ctx, query.kind, {
        where,
        orderBy: [{ expiryDate: 'asc' }, { id: 'asc' }],
        page: query.page,
        limit: query.limit,
      });
      return {
        data: await toItems(ctx, query.kind, rows, today),
        meta: buildPageMeta(query, total),
      };
    },
  };
}
