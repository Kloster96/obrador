import { z } from 'zod';
import { DOCUMENT_SCOPES } from './document-types.js';
import { paginationQuerySchema, type PageMeta } from './pagination.js';

/** Where an uploaded document is in its life. Review and expiry endpoints arrive in tanda 4. */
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

export const listEmployeeDocumentsQuerySchema = paginationQuerySchema
  .extend({
    status: z.enum(DOCUMENT_STATUSES).optional(),
    documentTypeId: z.uuid().optional(),
  })
  .strict();

export const listCompanyDocumentsQuerySchema = listEmployeeDocumentsQuerySchema;

export type UploadDocumentBody = z.infer<typeof uploadDocumentBodySchema>;
export type ListEmployeeDocumentsQuery = z.infer<typeof listEmployeeDocumentsQuerySchema>;
export type ListCompanyDocumentsQuery = z.infer<typeof listCompanyDocumentsQuerySchema>;

/** A stored document. The storage key is never exposed; the hash only to ADMIN and HSE. */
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
  medicalResult: MedicalResult | null;
  status: DocumentStatus;
  uploadedById: string;
  reviewedById: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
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
