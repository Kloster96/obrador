import type { Role } from '@obrador/shared';
import { AppError } from '../http/errors.js';
import { addDays } from '../time/today-in-time-zone.js';

/** Pure rules of a document upload (dates, first status, download name): no I/O, unit tested. */

export type DocumentStatus = 'PENDING_REVIEW' | 'APPROVED' | 'EXPIRED';

/**
 * Dates of an upload, all `YYYY-MM-DD`. `today` is the date in the ORGANIZATION's time zone.
 * - The issue date cannot be in the future.
 * - An explicit expiry must not be before the issue date.
 * - Without an expiry: the type's default validity counts the issue day as day 1, so N days end on
 *   issue + N - 1 (valid THROUGH the expiry date: exactly N calendar days). A type without a default
 *   validity asks for the expiry.
 */
export function resolveDates(
  input: { issueDate: string; expiryDate?: string | undefined; today: string },
  defaultValidityDays: number | null,
): { issueDate: string; expiryDate: string } {
  const { issueDate, expiryDate, today } = input;
  if (issueDate > today) {
    throw new AppError(
      422,
      'ISSUE_DATE_IN_FUTURE',
      'La fecha de emisión no puede ser posterior a hoy.',
    );
  }
  if (expiryDate !== undefined) {
    if (expiryDate < issueDate) {
      throw new AppError(
        422,
        'EXPIRY_BEFORE_ISSUE',
        'El vencimiento no puede ser anterior a la fecha de emisión.',
      );
    }
    return { issueDate, expiryDate };
  }
  if (defaultValidityDays === null) {
    throw new AppError(
      422,
      'EXPIRY_DATE_REQUIRED',
      'Este tipo de documento no tiene vigencia fija: cargá la fecha de vencimiento.',
    );
  }
  return { issueDate, expiryDate: addDays(issueDate, defaultValidityDays - 1) };
}

/**
 * First status of an uploaded document. One whose expiry is already past is EXPIRED right away
 * (history: it never counts as valid and never enters the review queue). A SUPERVISOR's upload
 * otherwise always waits for review (it comes from the field); for the others the document type
 * decides.
 */
export function initialStatus(
  role: Role,
  requiresReview: boolean,
  expired = false,
): DocumentStatus {
  if (expired) return 'EXPIRED';
  if (role === 'SUPERVISOR') return 'PENDING_REVIEW';
  return requiresReview ? 'PENDING_REVIEW' : 'APPROVED';
}

/** `Apto médico (2026)` -> `apto-medico-2026`. Lowercase ASCII letters, digits and dashes only. */
export function slugify(text: string): string {
  const slug = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // combining diacritical marks
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug === '' ? 'documento' : slug;
}

/**
 * Name the browser saves a download as: `<type-slug>-<reference>.<ext>`. Both parts are slugified,
 * so the result is ASCII-safe inside `Content-Disposition` whatever a user typed in the type name
 * or the file number. The extension comes from the DETECTED type, never from the original name.
 */
export function buildDownloadFileName(
  documentTypeName: string,
  reference: string,
  extension: string,
): string {
  return `${slugify(documentTypeName)}-${slugify(reference)}.${extension}`;
}
