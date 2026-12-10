import { z } from 'zod';
import { DOCUMENT_SCOPES } from './document-types.js';
import { booleanQuery, paginationQuerySchema, type PageMeta } from './pagination.js';

/**
 * Eligibility (habilitación): may this employee work for this client on this date? Binary, no
 * "expiring soon" state. The contract of the two read endpoints; the rules live in the API
 * (`apps/api/src/eligibility`), never in n8n or the web.
 */

/**
 * Why one REQUIRED document does not enable the employee, most specific first (this is also the
 * precedence the API applies when a requirement has several documents):
 * - MEDICAL_NOT_FIT: an approved, in-date medical document says UNFIT;
 * - PENDING_REVIEW: a document covering the date waits for review (it NEVER enables);
 * - EXPIRED: approved document(s) exist but none covers the date;
 * - REJECTED: the only documents were rejected;
 * - MISSING: no document at all.
 */
export const ELIGIBILITY_REQUIREMENT_REASONS = [
  'MEDICAL_NOT_FIT',
  'PENDING_REVIEW',
  'EXPIRED',
  'REJECTED',
  'MISSING',
] as const;
export type EligibilityRequirementReason = (typeof ELIGIBILITY_REQUIREMENT_REASONS)[number];

/** Top-level reasons: a blocking requirement's reason, or the state of the employee or client. */
export const ELIGIBILITY_REASONS = [
  'EMPLOYEE_INACTIVE',
  'CLIENT_INACTIVE',
  ...ELIGIBILITY_REQUIREMENT_REASONS,
] as const;
export type EligibilityReason = (typeof ELIGIBILITY_REASONS)[number];

/** Where a requirement comes from: the client asks for it, every client does, or both. */
export const REQUIREMENT_SOURCES = ['CLIENT', 'MANDATORY', 'BOTH'] as const;
export type RequirementSource = (typeof REQUIREMENT_SOURCES)[number];

export const ELIGIBILITY_STATUSES = ['ELIGIBLE', 'INELIGIBLE'] as const;
export type EligibilityStatus = (typeof ELIGIBILITY_STATUSES)[number];

/** A date can be asked for up to this many days back (today included in the window: today - 31). */
export const ELIGIBILITY_MAX_DAYS_BACK = 31;
/** The matrix has one column per active client: more than this is refused (narrow with clientId). */
export const ELIGIBILITY_MATRIX_MAX_CLIENTS = 50;

/** `date` is optional and defaults to today in the organization's time zone. */
const dateOnlySchema = z.iso.date();

export const employeeEligibilityQuerySchema = z
  .object({
    clientId: z.uuid(),
    date: dateOnlySchema.optional(),
  })
  .strict();

export const eligibilityMatrixQuerySchema = paginationQuerySchema
  .extend({
    /** Narrows the columns to one client (it may be an inactive one). */
    clientId: z.uuid().optional(),
    date: dateOnlySchema.optional(),
    /** Inactive employees are left out unless asked for. */
    includeInactive: booleanQuery.default(false),
  })
  .strict();

export type EmployeeEligibilityQuery = z.infer<typeof employeeEligibilityQuerySchema>;
export type EligibilityMatrixQuery = z.infer<typeof eligibilityMatrixQuerySchema>;

export interface EligibilityRequirementDto {
  documentTypeId: string;
  documentTypeName: string;
  scope: (typeof DOCUMENT_SCOPES)[number];
  source: RequirementSource;
  status: 'OK' | 'BLOCKING';
  /** Only when BLOCKING. */
  reason?: EligibilityRequirementReason;
  /** Only when OK: the expiry (`YYYY-MM-DD`) of the document that covers the date. */
  expiryDate?: string;
}

export interface EmployeeEligibilityDto {
  employeeId: string;
  clientId: string;
  /** The date evaluated, `YYYY-MM-DD`. */
  date: string;
  eligible: boolean;
  status: EligibilityStatus;
  /** Null when eligible. */
  reason: EligibilityReason | null;
  /** True when a COMPANY-scope document is what blocks (it blocks every employee). */
  blockedByCompany: boolean;
  requirements: EligibilityRequirementDto[];
}

export interface EligibilityMatrixCellDto {
  eligible: boolean;
  blockingCount: number;
  /** Top reason, null when eligible. */
  reason: EligibilityReason | null;
}

/** Only what a roster needs: never DNI or CUIL. */
export interface EligibilityMatrixRowDto {
  employeeId: string;
  fileNumber: string;
  firstName: string;
  lastName: string;
  active: boolean;
  /** One cell per column, keyed by client id. */
  cells: Record<string, EligibilityMatrixCellDto>;
}

export interface EligibilityMatrixResponse {
  date: string;
  clients: { id: string; name: string }[];
  data: EligibilityMatrixRowDto[];
  meta: PageMeta;
}
