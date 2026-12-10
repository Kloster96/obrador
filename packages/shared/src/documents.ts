import { z } from 'zod';
import { DOCUMENT_SCOPES } from './document-types.js';
import { booleanQuery, paginationQuerySchema, type PageMeta } from './pagination.js';

/** Where an uploaded document is in its life: PENDING_REVIEW -> APPROVED | REJECTED -> EXPIRED. */
export const DOCUMENT_STATUSES = ['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'EXPIRED'] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

/** Result of a medical check: the ONLY thing stored about it (never a diagnosis). */
export const MEDICAL_RESULTS = ['FIT', 'UNFIT'] as const;
export type MedicalResult = (typeof MEDICAL_RESULTS)[number];

/** Files above this size are refused (413). Also the multer limit. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Lifetime of a presigned download link, in seconds. */
export const DOWNLOAD_LINK_SECONDS = 300;

/** Calendar date without time, `YYYY-MM-DD`. */
const dateOnlySchema = z.iso.date();

/** A multipart text field left blank by a form arrives as "": treat it as absent. */
const blankAsAbsent = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

/**
 * The text fields of the upload form (the file travels in the `file` part, validated by content).
 * Strict: status, uploader, organization and file fields can never be sent by the client.
 */
export const uploadDocumentBodySchema = z
  .object({
    documentTypeId: z.uuid(),
    issueDate: dateOnlySchema,
    /** Optional when the type has a default validity (issue date + days). */
    expiryDate: blankAsAbsent(dateOnlySchema),
    /** Required for medical types, forbidden for the others (checked by the API). */
    medicalResult: blankAsAbsent(z.enum(MEDICAL_RESULTS)),
  })
  .strict();

/**
 * Optional header of both upload routes: a UUID the client generates once per upload attempt and
 * resends unchanged on every retry. The API returns the document it already created for that key
 * (per organization and user) instead of creating another one.
 */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
export const idempotencyKeySchema = z.uuid();

export const listEmployeeDocumentsQuerySchema = paginationQuerySchema
  .extend({
    status: z.enum(DOCUMENT_STATUSES).optional(),
    documentTypeId: z.uuid().optional(),
  })
  .strict();

export const listCompanyDocumentsQuerySchema = listEmployeeDocumentsQuerySchema;

/**
 * Body of a rejection. The reason is free text typed by a person: it is stored as text and must be
 * escaped wherever it is rendered (HTML, PDF, email). Never put personal or medical details in it.
 */
export const rejectDocumentBodySchema = z
  .object({ reason: z.string().trim().min(3).max(500) })
  .strict();

export const DOCUMENT_KINDS = ['EMPLOYEE', 'COMPANY'] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** Review queue. One kind per request: the two models are paginated separately. */
export const pendingReviewQuerySchema = paginationQuerySchema
  .extend({ kind: z.enum(DOCUMENT_KINDS) })
  .strict();

/**
 * Documents about to expire (APPROVED, within `days`) and, by default, the already EXPIRED ones.
 * By default it leaves out the superseded ones: those already replaced by a valid (APPROVED, not
 * expired) document of the same employee and type (company: same type) that lasts longer.
 */
export const expiringDocumentsQuerySchema = paginationQuerySchema
  .extend({
    kind: z.enum(DOCUMENT_KINDS),
    days: z.coerce.number().int().min(0).max(365).default(30),
    includeExpired: booleanQuery.default(true),
    includeSuperseded: booleanQuery.default(false),
  })
  .strict();

export type RejectDocumentBody = z.infer<typeof rejectDocumentBodySchema>;
export type PendingReviewQuery = z.infer<typeof pendingReviewQuerySchema>;
export type ExpiringDocumentsQuery = z.infer<typeof expiringDocumentsQuerySchema>;
export type UploadDocumentBody = z.infer<typeof uploadDocumentBodySchema>;
export type ListEmployeeDocumentsQuery = z.infer<typeof listEmployeeDocumentsQuerySchema>;
export type ListCompanyDocumentsQuery = z.infer<typeof listCompanyDocumentsQuerySchema>;

/**
 * A stored document. The storage key is never exposed; the hash only to ADMIN and HSE; the medical
 * result (health data, Ley 25.326) and the rejection reason (free text) only to ADMIN, HSE and
 * SUPERVISOR (who only reaches their own crew): VIEWER gets metadata without those keys.
 */
export interface DocumentDto {
  id: string;
  /** Null for company documents. */
  employeeId: string | null;
  documentTypeId: string;
  scope: (typeof DOCUMENT_SCOPES)[number];
  /** False for medical documents: they carry no file. */
  hasFile: boolean;
  mimeType: string | null;
  sizeBytes: number | null;
  /** Present only for ADMIN and HSE. */
  sha256?: string | null;
  issueDate: string;
  expiryDate: string;
  /** Present only for ADMIN, HSE and SUPERVISOR. */
  medicalResult?: MedicalResult | null;
  status: DocumentStatus;
  uploadedById: string;
  reviewedById: string | null;
  reviewedAt: string | null;
  /** Present only for ADMIN, HSE and SUPERVISOR. */
  rejectionReason?: string | null;
  createdAt: string;
}

export interface DocumentListResponse {
  data: DocumentDto[];
  meta: PageMeta;
}

export interface DownloadLinkResponse {
  url: string;
  expiresIn: number;
}

/** What a reviewer needs to decide without opening each document. No DNI or CUIL, ever. */
export interface ReviewQueueItemDto {
  kind: DocumentKind;
  id: string;
  documentTypeId: string;
  documentTypeName: string;
  /** Employee documents only. */
  employeeId: string | null;
  employeeFileNumber: string | null;
  employeeName: string | null;
  hasFile: boolean;
  medicalResult: MedicalResult | null;
  issueDate: string;
  expiryDate: string;
  status: DocumentStatus;
  /** Calendar days from today (organization time zone) to the expiry; negative once it passed. */
  daysToExpiry: number;
  /** When the document was uploaded. */
  uploadedAt: string;
  uploadedById: string;
  uploadedByName: string;
}

export interface ReviewQueueResponse {
  data: ReviewQueueItemDto[];
  meta: PageMeta;
}
