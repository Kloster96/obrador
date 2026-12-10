import type { DocumentStatus } from '@obrador/shared';

/**
 * Which document is the CURRENT one for a requirement, and which ones it replaced. Pure functions
 * (no I/O): the expiring listing uses them.
 *
 * NOT the eligibility rule. This file answers "is it valid TODAY" from the current status (APPROVED +
 * not past its expiry), which is what the work queues need. Eligibility answers "was it valid on
 * date D" (possibly in the past) from `approvedAt` and the dates, ignoring the status, in
 * `eligibility/eligibility.ts`. The two differ on purpose: a document approved and later expired by
 * the job is not "current" here but still enables a past date there.
 *
 * - A document is currently valid when it is APPROVED and its expiry is today or later (valid
 *   THROUGH the expiry date, organization time zone). The status alone is not enough: the expiry
 *   job may not have swept a past document yet.
 * - Documents are grouped by subject and type: the employee and the type for employee documents,
 *   the type alone for company documents (`employeeId` null).
 * - The best current document of a group is its valid one that lasts the longest.
 * - A document is superseded when its group has a best current document that expires strictly
 *   AFTER it. A tie replaces nothing, and the best document never supersedes itself.
 */

export interface CoverageDocument {
  id: string;
  /** Null for company documents. */
  employeeId: string | null;
  documentTypeId: string;
  status: DocumentStatus;
  /** `YYYY-MM-DD`. */
  expiryDate: string;
}

export type CoverageKey = string;

/** The group a document belongs to: employee + type, or type alone for company documents. */
export const coverageKey = (doc: Pick<CoverageDocument, 'employeeId' | 'documentTypeId'>) =>
  `${doc.employeeId ?? 'company'}:${doc.documentTypeId}`;

export function isCurrentlyValid(
  doc: Pick<CoverageDocument, 'status' | 'expiryDate'>,
  today: string,
): boolean {
  return doc.status === 'APPROVED' && doc.expiryDate >= today;
}

/** Per group, the currently valid document that lasts the longest. Groups without one are absent. */
export function bestCurrentDocuments<T extends CoverageDocument>(
  docs: readonly T[],
  today: string,
): Map<CoverageKey, T> {
  const best = new Map<CoverageKey, T>();
  for (const doc of docs) {
    if (!isCurrentlyValid(doc, today)) continue;
    const key = coverageKey(doc);
    const current = best.get(key);
    if (!current || doc.expiryDate > current.expiryDate) best.set(key, doc);
  }
  return best;
}

export function isSuperseded(
  doc: Pick<CoverageDocument, 'employeeId' | 'documentTypeId' | 'expiryDate'>,
  best: ReadonlyMap<CoverageKey, Pick<CoverageDocument, 'expiryDate'>>,
): boolean {
  const replacement = best.get(coverageKey(doc));
  return replacement !== undefined && replacement.expiryDate > doc.expiryDate;
}
