import type { Logger } from 'pino';
import {
  type DocumentDto,
  type DocumentKind,
  type DocumentStatus,
  type RejectDocumentBody,
} from '@obrador/shared';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit } from '../audit/best-effort.js';
import { AppError, notFound } from '../http/errors.js';
import { todayInTimeZone } from '../time/today-in-time-zone.js';
import { toDocumentDto, type DocumentContext } from './document-service.js';

/**
 * Review of uploaded documents: PENDING_REVIEW -> APPROVED | REJECTED, nothing else.
 *
 * Race-safety without raw SQL: the transition is ONE conditional statement
 * (`updateManyAndReturn` where status = PENDING_REVIEW), so two reviewers cannot both win; the
 * loser gets 0 rows and re-reads the row only to tell 404 / not pending / expired apart. An
 * approved document is final: it is never un-approved (a new one is uploaded instead).
 *
 * Approving also requires `expiryDate >= today` (organization time zone, valid THROUGH that day):
 * approving an expired document makes no sense. Rejecting one is allowed (it never makes it valid).
 *
 * The audit row is written AFTER the change is committed and is best-effort (like the other
 * business audits): failing the request would give a 500 for a change that did happen and invite a
 * retry that can only answer 409. Download links are the exception (docs/seguridad.md). The
 * rejection reason stays in the row and is NOT copied to the audit snapshot (free text typed by a
 * person could carry personal data).
 *
 * A reviewer MAY review a document they uploaded themselves (supuesto 29): the audit row shows
 * `uploadedById` and `selfReview`.
 */

export interface ReviewServiceDeps {
  audit: AuditService;
  logger: Logger;
  now: () => Date;
}

export interface ReviewService {
  approve(ctx: DocumentContext, kind: DocumentKind, id: string): Promise<DocumentDto>;
  reject(
    ctx: DocumentContext,
    kind: DocumentKind,
    id: string,
    body: RejectDocumentBody,
  ): Promise<DocumentDto>;
}

const toDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

interface ReviewedRow {
  id: string;
  employeeId?: string;
  documentTypeId: string;
  status: DocumentStatus;
  issueDate: Date;
  expiryDate: Date;
  uploadedById: string;
  reviewedById: string | null;
  reviewedAt: Date | null;
  rejectionReason: string | null;
  fileKey: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  createdAt: Date;
  medicalResult?: 'FIT' | 'UNFIT' | null;
}

export function createReviewService(deps: ReviewServiceDeps): ReviewService {
  const auditAfterWrite = bestEffortAudit(deps.audit, deps.logger);

  async function review(
    ctx: DocumentContext,
    kind: DocumentKind,
    id: string,
    outcome: { status: 'APPROVED' } | { status: 'REJECTED'; rejectionReason: string },
  ): Promise<DocumentDto> {
    const { db, actor } = ctx;
    const at = deps.now();
    const organization = await db.organization.findUniqueOrThrow({
      where: { id: actor.organizationId },
    });
    const today = toDbDate(todayInTimeZone(organization.timezone, at));
    // approvedAt = the same instant as reviewedAt: it is the fact eligibility is computed from, and
    // the database CHECK refuses APPROVED without it.
    const data = {
      ...outcome,
      reviewedById: actor.id,
      reviewedAt: at,
      ...(outcome.status === 'APPROVED' ? { approvedAt: at } : {}),
    };
    // Approving needs a document still valid today; the same statement checks it.
    const where = {
      id,
      status: 'PENDING_REVIEW' as const,
      ...(outcome.status === 'APPROVED' ? { expiryDate: { gte: today } } : {}),
    };

    const [row] = (
      kind === 'EMPLOYEE'
        ? await db.employeeDocument.updateManyAndReturn({ where, data })
        : await db.companyDocument.updateManyAndReturn({ where, data })
    ) as ReviewedRow[];
    if (!row) throw await whyNotReviewable(ctx, kind, id, today);

    await auditAfterWrite.record({
      organizationId: actor.organizationId,
      actorUserId: actor.id,
      action: `${kind}_DOCUMENT_${outcome.status}`,
      entityType: kind === 'EMPLOYEE' ? 'EmployeeDocument' : 'CompanyDocument',
      entityId: row.id,
      before: { status: 'PENDING_REVIEW' },
      after: {
        status: row.status,
        documentTypeId: row.documentTypeId,
        ...(row.employeeId === undefined ? {} : { employeeId: row.employeeId }),
        expiryDate: row.expiryDate,
        medicalResult: row.medicalResult ?? null,
        uploadedById: row.uploadedById,
        selfReview: row.uploadedById === actor.id,
      },
      ...ctx.client,
    });
    return toDocumentDto(row, kind, actor);
  }

  /** The update touched nothing: find out why (404, already reviewed, or expired). */
  async function whyNotReviewable(
    { db }: DocumentContext,
    kind: DocumentKind,
    id: string,
    today: Date,
  ): Promise<AppError> {
    const current =
      kind === 'EMPLOYEE'
        ? await db.employeeDocument.findFirst({ where: { id } })
        : await db.companyDocument.findFirst({ where: { id } });
    if (!current) return notFound('No encontramos el documento.');
    if (current.status !== 'PENDING_REVIEW') {
      return new AppError(
        409,
        'DOCUMENT_NOT_PENDING_REVIEW',
        'El documento ya no está pendiente de revisión: solo se pueden revisar los pendientes.',
      );
    }
    if (current.expiryDate < today) {
      return new AppError(
        409,
        'DOCUMENT_EXPIRED',
        'El documento ya venció: no se puede aprobar. Cargá uno vigente.',
      );
    }
    // Pending and valid, yet the update matched nothing: someone else just reviewed it.
    return new AppError(
      409,
      'DOCUMENT_NOT_PENDING_REVIEW',
      'El documento ya no está pendiente de revisión: solo se pueden revisar los pendientes.',
    );
  }

  return {
    approve: (ctx, kind, id) => review(ctx, kind, id, { status: 'APPROVED' }),
    reject: (ctx, kind, id, body) =>
      review(ctx, kind, id, { status: 'REJECTED', rejectionReason: body.reason }),
  };
}
