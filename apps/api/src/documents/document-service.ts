import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import {
  buildPageMeta,
  DOWNLOAD_LINK_SECONDS,
  type AuthUser,
  type DocumentDto,
  type DocumentListResponse,
  type DocumentScope,
  type DocumentStatus,
  type DownloadLinkResponse,
  type ListCompanyDocumentsQuery,
  type ListEmployeeDocumentsQuery,
  type MedicalResult,
  type UploadDocumentBody,
} from '@obrador/shared';
import type { AuditService } from '../audit/audit-service.js';
import { bestEffortAudit, reportBestEffortFailure } from '../audit/best-effort.js';
import type { ClientInfo } from '../auth/auth-service.js';
import type { ScopedPrisma } from '../db/scoped-prisma.js';
import { validateUploadedFile, type ValidatedFile } from '../files/file-validation.js';
import { AppError, notFound } from '../http/errors.js';
import type { ObjectStorage } from '../storage/object-storage.js';
import { todayInTimeZone } from '../time/today-in-time-zone.js';
import { buildDownloadFileName, initialStatus, resolveDates } from './upload-rules.js';

/**
 * Employee and company documents (upload, history, download links).
 *
 * Every query goes through the organization-scoped client in `ctx.db`, one model per call (the
 * scoped client refuses relations); another organization's ids are 404s. On top of that:
 *  - a SUPERVISOR only reaches the employees of their own crew (404 otherwise, never 403);
 *  - the file is validated by its BYTES and written to storage FIRST, the row second; if the row
 *    cannot be written the object is deleted (best effort). A failed delete leaves an orphan
 *    object nobody points at: documented in docs/seguridad.md;
 *  - medical types take no file at all (docs/reglas-de-negocio.md, supuesto 12);
 *  - the storage key is `{organizationId}/{uuid}`, never derived from the original filename, and
 *    never leaves this module (the DTO has `hasFile`, not the key);
 *  - an optional Idempotency-Key (per organization AND uploader) makes a retried upload return the
 *    document it already created, without storing the file again. It is checked after the form is
 *    parsed (the target is in it) and BEFORE anything is stored. Two simultaneous requests with the
 *    same key both pass that check: the unique index lets one row in, the loser's object is
 *    deleted by the usual compensation and the loser answers with the winner's document.
 */

export interface DocumentContext {
  db: ScopedPrisma;
  actor: AuthUser;
  client: ClientInfo;
}

export interface DocumentServiceDeps {
  audit: AuditService;
  logger: Logger;
  storage: ObjectStorage;
  /** The clock (injectable so tests can sit right at midnight). */
  now: () => Date;
}

export interface DocumentService {
  uploadEmployeeDocument(
    ctx: DocumentContext,
    employeeId: string,
    body: UploadDocumentBody,
    file: Buffer | undefined,
    idempotencyKey?: string,
  ): Promise<DocumentDto>;
  listEmployeeDocuments(
    ctx: DocumentContext,
    employeeId: string,
    query: ListEmployeeDocumentsQuery,
  ): Promise<DocumentListResponse>;
  employeeDownloadLink(ctx: DocumentContext, documentId: string): Promise<DownloadLinkResponse>;
  uploadCompanyDocument(
    ctx: DocumentContext,
    body: UploadDocumentBody,
    file: Buffer | undefined,
    idempotencyKey?: string,
  ): Promise<DocumentDto>;
  listCompanyDocuments(
    ctx: DocumentContext,
    query: ListCompanyDocumentsQuery,
  ): Promise<DocumentListResponse>;
  companyDownloadLink(ctx: DocumentContext, documentId: string): Promise<DownloadLinkResponse>;
}

interface DocumentRow {
  id: string;
  employeeId?: string;
  documentTypeId: string;
  fileKey: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  issueDate: Date;
  expiryDate: Date;
  medicalResult?: MedicalResult | null;
  status: DocumentStatus;
  uploadedById: string;
  reviewedById: string | null;
  reviewedAt: Date | null;
  rejectionReason: string | null;
  createdAt: Date;
}

interface DocumentTypeRow {
  id: string;
  name: string;
  scope: DocumentScope;
  active: boolean;
  isMedical: boolean;
  requiresReview: boolean;
  defaultValidityDays: number | null;
}

/** Roles that may see the SHA-256 of a document. */
const HASH_ROLES: readonly string[] = ['ADMIN', 'HSE'];
/**
 * Roles that may see the medical result (health data, a sensitive category under Ley 25.326) and
 * the rejection reason (free text that may carry personal details). A SUPERVISOR only reaches
 * their own crew. VIEWER gets the document without those two keys.
 */
const SENSITIVE_FIELD_ROLES: readonly string[] = ['ADMIN', 'HSE', 'SUPERVISOR'];

/** File extension of a stored (detected) mimetype, for the download name. */
const EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};

const isoDate = (date: Date): string => date.toISOString().slice(0, 10);

/** What an upload is FOR: an Idempotency-Key may only ever be replayed for the same target. */
type UploadTarget =
  | { scope: 'EMPLOYEE'; employeeId: string; documentTypeId: string }
  | { scope: 'COMPANY'; documentTypeId: string };

const KEY_REUSED = () =>
  new AppError(
    422,
    'IDEMPOTENCY_KEY_REUSED',
    'Esa clave de reintento (Idempotency-Key) ya se usó para otra carga. Generá una nueva para esta carga.',
  );

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
const toDbDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/** Explicit mapper: the DB row is never spread into a response, and the storage key never leaves. */
export function toDocumentDto(
  row: DocumentRow,
  scope: DocumentScope,
  actor: AuthUser,
): DocumentDto {
  return {
    id: row.id,
    employeeId: row.employeeId ?? null,
    documentTypeId: row.documentTypeId,
    scope,
    hasFile: row.fileKey !== null,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    ...(HASH_ROLES.includes(actor.role) ? { sha256: row.sha256 } : {}),
    issueDate: isoDate(row.issueDate),
    expiryDate: isoDate(row.expiryDate),
    ...(SENSITIVE_FIELD_ROLES.includes(actor.role)
      ? { medicalResult: row.medicalResult ?? null, rejectionReason: row.rejectionReason }
      : {}),
    status: row.status,
    uploadedById: row.uploadedById,
    reviewedById: row.reviewedById,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** What an upload decided, before anything is written. */
interface PreparedUpload {
  type: DocumentTypeRow;
  file: ValidatedFile | null;
  issueDate: Date;
  expiryDate: Date;
  medicalResult: MedicalResult | null;
  status: DocumentStatus;
  /** Set only for an auto-approved upload: the moment it was approved (= now). */
  approvedAt: Date | null;
}

export function createDocumentService(deps: DocumentServiceDeps): DocumentService {
  const { storage, now } = deps;
  // Uploads are audited AFTER the row is persisted: best-effort, like the other services.
  const auditAfterWrite = bestEffortAudit(deps.audit, deps.logger);

  /** An employee the actor may act on: a SUPERVISOR only sees their own crew (404 otherwise). */
  async function loadEmployee({ db, actor }: DocumentContext, id: string) {
    const row = await db.employee.findFirst({
      where: { id, ...(actor.role === 'SUPERVISOR' ? { supervisorId: actor.id } : {}) },
    });
    if (!row) throw notFound('No encontramos al empleado.');
    return row;
  }

  async function loadType({ db }: DocumentContext, id: string): Promise<DocumentTypeRow> {
    const type = await db.documentType.findFirst({ where: { id } });
    if (!type) throw notFound('No encontramos el tipo de documento.');
    return type;
  }

  function assertTypeUsable(type: DocumentTypeRow, scope: DocumentScope) {
    if (type.scope !== scope) {
      throw new AppError(
        422,
        'DOCUMENT_TYPE_SCOPE_MISMATCH',
        scope === 'EMPLOYEE'
          ? 'Ese tipo de documento es de la empresa, no de un empleado.'
          : 'Ese tipo de documento es de un empleado, no de la empresa.',
      );
    }
    if (!type.active) {
      throw new AppError(
        422,
        'DOCUMENT_TYPE_INACTIVE',
        'El tipo de documento está desactivado: no se pueden cargar documentos de ese tipo.',
      );
    }
  }

  /** Every rule of an upload, in one place and BEFORE anything is stored. */
  async function prepare(
    ctx: DocumentContext,
    type: DocumentTypeRow,
    body: UploadDocumentBody,
    received: Buffer | undefined,
  ): Promise<PreparedUpload> {
    const { db, actor } = ctx;
    // A form that always sends the `file` field sends it empty when nothing was picked: on a
    // medical type that is "no file". A non-medical type keeps FILE_EMPTY (validateUploadedFile).
    const buffer = type.isMedical && received?.length === 0 ? undefined : received;
    if (type.isMedical) {
      if (buffer !== undefined) {
        throw new AppError(
          422,
          'FILE_NOT_ALLOWED_FOR_MEDICAL_TYPE',
          'Los aptos médicos no llevan archivo: cargá solo el resultado y las fechas.',
        );
      }
      if (body.medicalResult === undefined) {
        throw new AppError(
          422,
          'MEDICAL_RESULT_REQUIRED',
          'Indicá si el resultado del apto médico es apto o no apto.',
        );
      }
    } else {
      if (body.medicalResult !== undefined) {
        throw new AppError(
          422,
          'MEDICAL_RESULT_NOT_ALLOWED',
          'El resultado médico solo se carga en tipos de documento médicos.',
        );
      }
      if (buffer === undefined) {
        throw new AppError(400, 'FILE_REQUIRED', 'Falta el archivo del documento.');
      }
    }
    const file = buffer === undefined ? null : validateUploadedFile(buffer);

    const organization = await db.organization.findUniqueOrThrow({
      where: { id: actor.organizationId },
    });
    const at = now();
    const today = todayInTimeZone(organization.timezone, at);
    const dates = resolveDates(
      { issueDate: body.issueDate, expiryDate: body.expiryDate, today },
      type.defaultValidityDays,
    );
    // Valid THROUGH its expiry date: only a date strictly before today is already expired.
    const status = initialStatus(actor.role, type.requiresReview, dates.expiryDate < today);
    return {
      type,
      file,
      issueDate: toDbDate(dates.issueDate),
      expiryDate: toDbDate(dates.expiryDate),
      medicalResult: type.isMedical ? (body.medicalResult ?? null) : null,
      status,
      // Auto-approved (no review needed): approved by the upload itself. The database CHECK
      // refuses APPROVED without this.
      approvedAt: status === 'APPROVED' ? at : null,
    };
  }

  /**
   * Storage first, database second. If the row cannot be written, the object is removed so it is
   * not left behind (a failed removal is logged without any file data and leaves an orphan).
   */
  async function storeThenPersist<Row>(
    { actor }: DocumentContext,
    prepared: PreparedUpload,
    buffer: Buffer | undefined,
    persist: (stored: {
      fileKey: string | null;
      mimeType: string | null;
      sizeBytes: number | null;
      sha256: string | null;
    }) => Promise<Row>,
  ): Promise<Row> {
    const { file } = prepared;
    if (file === null || buffer === undefined) {
      return persist({ fileKey: null, mimeType: null, sizeBytes: null, sha256: null });
    }
    const fileKey = `${actor.organizationId}/${randomUUID()}`;
    await storage.put(fileKey, buffer, file.mimeType);
    try {
      return await persist({
        fileKey,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
      });
    } catch (error) {
      try {
        await storage.delete(fileKey);
      } catch (cleanupError) {
        reportBestEffortFailure(
          deps.logger,
          cleanupError,
          'Could not delete the stored object after the database write failed (orphan object)',
        );
      }
      throw error;
    }
  }

  /**
   * The document this user already created with `key` (in either table): its DTO when the target
   * is the same, 422 IDEMPOTENCY_KEY_REUSED when it is not (never another resource), null when the
   * key was never used. The DTO shows the CURRENT state (it may have been reviewed since).
   */
  async function replay(
    { db, actor }: DocumentContext,
    key: string | undefined,
    target: UploadTarget,
  ): Promise<DocumentDto | null> {
    if (key === undefined) return null;
    const where = { uploadedById: actor.id, idempotencyKey: key };
    const [employeeRow, companyRow] = await Promise.all([
      db.employeeDocument.findFirst({ where }),
      db.companyDocument.findFirst({ where }),
    ]);
    if (employeeRow) {
      const same =
        target.scope === 'EMPLOYEE' &&
        employeeRow.employeeId === target.employeeId &&
        employeeRow.documentTypeId === target.documentTypeId;
      if (!same) throw KEY_REUSED();
      return toDocumentDto(employeeRow, 'EMPLOYEE', actor);
    }
    if (companyRow) {
      const same =
        target.scope === 'COMPANY' && companyRow.documentTypeId === target.documentTypeId;
      if (!same) throw KEY_REUSED();
      return toDocumentDto(companyRow, 'COMPANY', actor);
    }
    return null;
  }

  /**
   * Runs the store-and-persist step; if it lost a same-key race (unique violation), its object was
   * already removed by the compensation and the winner's document is returned instead.
   */
  async function persistOrReplay<Row>(
    ctx: DocumentContext,
    key: string | undefined,
    target: UploadTarget,
    write: () => Promise<Row>,
  ): Promise<{ created: Row } | { replayed: DocumentDto }> {
    try {
      return { created: await write() };
    } catch (error) {
      if (key !== undefined && isUniqueViolation(error)) {
        const winner = await replay(ctx, key, target);
        if (winner) return { replayed: winner };
      }
      throw error;
    }
  }

  const uploadAuditSnapshot = (row: DocumentRow) => ({
    ...(row.employeeId === undefined ? {} : { employeeId: row.employeeId }),
    documentTypeId: row.documentTypeId,
    status: row.status,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    issueDate: isoDate(row.issueDate),
    expiryDate: isoDate(row.expiryDate),
    medicalResult: row.medicalResult ?? null,
  });

  /**
   * Download links are the access trail of personal documents, so the audit row is written BEFORE
   * the link is handed out and NOT best-effort: if it cannot be written, no link is issued.
   */
  async function issueLink(
    ctx: DocumentContext,
    action: 'EMPLOYEE_DOCUMENT_DOWNLOAD_LINK_ISSUED' | 'COMPANY_DOCUMENT_DOWNLOAD_LINK_ISSUED',
    entityType: 'EmployeeDocument' | 'CompanyDocument',
    row: DocumentRow,
    reference: string,
    typeName: string,
  ): Promise<DownloadLinkResponse> {
    if (row.fileKey === null || row.mimeType === null) {
      throw new AppError(
        404,
        'DOCUMENT_HAS_NO_FILE',
        'Este documento no tiene archivo para descargar.',
      );
    }
    const extension = EXTENSIONS[row.mimeType] ?? 'bin';
    await deps.audit.record({
      organizationId: ctx.actor.organizationId,
      actorUserId: ctx.actor.id,
      action,
      entityType,
      entityId: row.id,
      after: uploadAuditSnapshot(row),
      ...ctx.client,
    });
    const url = await storage.presignGet(row.fileKey, {
      expiresInSeconds: DOWNLOAD_LINK_SECONDS,
      downloadFileName: buildDownloadFileName(typeName, reference, extension),
      contentType: row.mimeType,
    });
    return { url, expiresIn: DOWNLOAD_LINK_SECONDS };
  }

  return {
    async uploadEmployeeDocument(ctx, employeeId, body, buffer, idempotencyKey) {
      const { db, actor } = ctx;
      const employee = await loadEmployee(ctx, employeeId);
      const target: UploadTarget = {
        scope: 'EMPLOYEE',
        employeeId: employee.id,
        documentTypeId: body.documentTypeId,
      };
      // A retry answers with what the first attempt created, even if the rules changed since.
      const replayed = await replay(ctx, idempotencyKey, target);
      if (replayed) return replayed;
      if (!employee.active) {
        throw new AppError(
          409,
          'EMPLOYEE_INACTIVE',
          'El empleado está dado de baja: reactivalo antes de cargarle documentos.',
        );
      }
      const type = await loadType(ctx, body.documentTypeId);
      assertTypeUsable(type, 'EMPLOYEE');
      const prepared = await prepare(ctx, type, body, buffer);

      const outcome = await persistOrReplay(ctx, idempotencyKey, target, () =>
        storeThenPersist(ctx, prepared, buffer, (stored) =>
          db.employeeDocument.create({
            data: {
              organizationId: actor.organizationId,
              employeeId: employee.id,
              documentTypeId: type.id,
              ...stored,
              issueDate: prepared.issueDate,
              expiryDate: prepared.expiryDate,
              medicalResult: prepared.medicalResult,
              status: prepared.status,
              approvedAt: prepared.approvedAt,
              uploadedById: actor.id,
              idempotencyKey: idempotencyKey ?? null,
            },
          }),
        ),
      );
      if ('replayed' in outcome) return outcome.replayed;
      const row = outcome.created;
      await auditAfterWrite.record({
        organizationId: actor.organizationId,
        actorUserId: actor.id,
        action: 'EMPLOYEE_DOCUMENT_UPLOADED',
        entityType: 'EmployeeDocument',
        entityId: row.id,
        after: uploadAuditSnapshot(row),
        ...ctx.client,
      });
      return toDocumentDto(row, 'EMPLOYEE', actor);
    },

    async listEmployeeDocuments(ctx, employeeId, query) {
      const { db, actor } = ctx;
      await loadEmployee(ctx, employeeId);
      const where = {
        employeeId,
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.documentTypeId === undefined ? {} : { documentTypeId: query.documentTypeId }),
      };
      const [rows, total] = await Promise.all([
        db.employeeDocument.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.employeeDocument.count({ where }),
      ]);
      return {
        data: rows.map((row) => toDocumentDto(row, 'EMPLOYEE', actor)),
        meta: buildPageMeta(query, total),
      };
    },

    async employeeDownloadLink(ctx, documentId) {
      const row = await ctx.db.employeeDocument.findFirst({ where: { id: documentId } });
      if (!row) throw notFound('No encontramos el documento.');
      // The crew rule applies to the document's employee too (404, not 403).
      const employee = await loadEmployee(ctx, row.employeeId);
      const type = await loadType(ctx, row.documentTypeId);
      return issueLink(
        ctx,
        'EMPLOYEE_DOCUMENT_DOWNLOAD_LINK_ISSUED',
        'EmployeeDocument',
        row,
        employee.fileNumber,
        type.name,
      );
    },

    async uploadCompanyDocument(ctx, body, buffer, idempotencyKey) {
      const { db, actor } = ctx;
      const target: UploadTarget = { scope: 'COMPANY', documentTypeId: body.documentTypeId };
      const replayed = await replay(ctx, idempotencyKey, target);
      if (replayed) return replayed;
      const type = await loadType(ctx, body.documentTypeId);
      assertTypeUsable(type, 'COMPANY');
      const prepared = await prepare(ctx, type, body, buffer);

      const outcome = await persistOrReplay(ctx, idempotencyKey, target, () =>
        storeThenPersist(ctx, prepared, buffer, (stored) =>
          db.companyDocument.create({
            data: {
              organizationId: actor.organizationId,
              documentTypeId: type.id,
              ...stored,
              issueDate: prepared.issueDate,
              expiryDate: prepared.expiryDate,
              status: prepared.status,
              approvedAt: prepared.approvedAt,
              uploadedById: actor.id,
              idempotencyKey: idempotencyKey ?? null,
            },
          }),
        ),
      );
      if ('replayed' in outcome) return outcome.replayed;
      const row = outcome.created;
      await auditAfterWrite.record({
        organizationId: actor.organizationId,
        actorUserId: actor.id,
        action: 'COMPANY_DOCUMENT_UPLOADED',
        entityType: 'CompanyDocument',
        entityId: row.id,
        after: uploadAuditSnapshot(row),
        ...ctx.client,
      });
      return toDocumentDto(row, 'COMPANY', actor);
    },

    async listCompanyDocuments({ db, actor }, query) {
      const where = {
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.documentTypeId === undefined ? {} : { documentTypeId: query.documentTypeId }),
      };
      const [rows, total] = await Promise.all([
        db.companyDocument.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (query.page - 1) * query.limit,
          take: query.limit,
        }),
        db.companyDocument.count({ where }),
      ]);
      return {
        data: rows.map((row) => toDocumentDto(row, 'COMPANY', actor)),
        meta: buildPageMeta(query, total),
      };
    },

    async companyDownloadLink(ctx, documentId) {
      const row = await ctx.db.companyDocument.findFirst({ where: { id: documentId } });
      if (!row) throw notFound('No encontramos el documento.');
      const type = await loadType(ctx, row.documentTypeId);
      return issueLink(
        ctx,
        'COMPANY_DOCUMENT_DOWNLOAD_LINK_ISSUED',
        'CompanyDocument',
        row,
        isoDate(row.issueDate),
        type.name,
      );
    },
  };
}
