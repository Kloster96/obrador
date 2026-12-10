import type {
  DocumentScope,
  DocumentStatus,
  EligibilityReason,
  EligibilityRequirementDto,
  EligibilityRequirementReason,
  EligibilityStatus,
  MedicalResult,
  RequirementSource,
} from '@obrador/shared';

/**
 * Eligibility (habilitación) rules. Pure functions: no I/O, no clock, no database. The service
 * loads the rows and calls these; the matrix calls them for many employees and clients.
 *
 * VALIDITY for a date D (`YYYY-MM-DD`) in the organization's time zone. A document enables D iff
 *  1. `approvedAt` is not null and is <= the END of day D in the organization's time zone;
 *  2. `issueDate <= D <= expiryDate` (valid THROUGH the expiry date);
 *  3. for a medical type, `medicalResult = FIT`.
 * The CURRENT `status` is deliberately ignored: the expiry job turns APPROVED into EXPIRED once the
 * date passes, and a document approved and valid on D must keep counting for D afterwards. That is
 * why `approvedAt` exists. (This differs on purpose from `documents/current-documents.ts`, which
 * answers "is it valid TODAY" for the work queues and may rely on status = APPROVED.)
 *
 * Approved AFTER D does not enable D, even if it was issued before D (supuesto 40): on D nobody had
 * approved it yet. A PENDING_REVIEW document never enables anything.
 *
 * Why a requirement is blocking, most specific first:
 *  MEDICAL_NOT_FIT  an approved-by-D document covering D says UNFIT;
 *  PENDING_REVIEW   a document covering D waits for review, or was only approved after D;
 *  EXPIRED          a non-rejected document expired before D and was approved by the end of D (or
 *                   never approved: swept by the job, or pending and about to be);
 *  REJECTED         a document issued by D was rejected;
 *  MISSING          nothing else: no document, or only documents issued after D (never valid for
 *                   D).
 * Medical documents are filtered to FIT BEFORE choosing the best one, so an UNFIT with a later
 * expiry never shadows a valid FIT.
 */

export interface EligibilityType {
  id: string;
  name: string;
  scope: DocumentScope;
  isMedical: boolean;
  active: boolean;
  mandatoryForAll: boolean;
}

export interface EligibilityDocument {
  documentTypeId: string;
  status: DocumentStatus;
  /** `YYYY-MM-DD`. */
  issueDate: string;
  /** `YYYY-MM-DD`. */
  expiryDate: string;
  approvedAt: Date | null;
  medicalResult: MedicalResult | null;
}

export interface RequiredType {
  type: EligibilityType;
  source: RequirementSource;
}

export interface EvaluationDate {
  /** `YYYY-MM-DD`. */
  date: string;
  /** Last millisecond of `date` in the organization's time zone (`endOfDayInTimeZone`). */
  endOfDay: Date;
}

/**
 * The required set of a client: the types the client requires (even if the type was deactivated
 * later, supuesto 22) plus the ACTIVE mandatory-for-all types, deduplicated by id. `types` must
 * contain at least those; others are ignored. COMPANY-scope types come first, then by name.
 */
export function requiredTypes(input: {
  clientTypeIds: readonly string[];
  types: readonly EligibilityType[];
}): RequiredType[] {
  const fromClient = new Set(input.clientTypeIds);
  const required: RequiredType[] = [];
  for (const type of input.types) {
    const byClient = fromClient.has(type.id);
    const mandatory = type.active && type.mandatoryForAll;
    if (!byClient && !mandatory) continue;
    required.push({
      type,
      source: byClient && mandatory ? 'BOTH' : byClient ? 'CLIENT' : 'MANDATORY',
    });
  }
  return required.sort(
    (a, b) =>
      Number(b.type.scope === 'COMPANY') - Number(a.type.scope === 'COMPANY') ||
      a.type.name.localeCompare(b.type.name) ||
      a.type.id.localeCompare(b.type.id),
  );
}

const covers = (doc: EligibilityDocument, date: string) =>
  doc.issueDate <= date && date <= doc.expiryDate;

const approvedByEndOfDay = (doc: EligibilityDocument, endOfDay: Date) =>
  doc.approvedAt !== null && doc.approvedAt.getTime() <= endOfDay.getTime();

function evaluateOne(
  { type, source }: RequiredType,
  allDocs: readonly EligibilityDocument[],
  { date, endOfDay }: EvaluationDate,
): EligibilityRequirementDto {
  const base = {
    documentTypeId: type.id,
    documentTypeName: type.name,
    scope: type.scope,
    source,
  };
  const docs = allDocs.filter((d) => d.documentTypeId === type.id);
  const blocking = (reason: EligibilityRequirementReason): EligibilityRequirementDto => ({
    ...base,
    status: 'BLOCKING',
    reason,
  });

  // Medical: only FIT counts, filtered BEFORE picking the document that lasts longest.
  const valid = docs.filter(
    (d) =>
      approvedByEndOfDay(d, endOfDay) &&
      covers(d, date) &&
      (!type.isMedical || d.medicalResult === 'FIT'),
  );
  if (valid.length > 0) {
    const expiryDate = valid.reduce((max, d) => (d.expiryDate > max ? d.expiryDate : max), '');
    return { ...base, status: 'OK', expiryDate };
  }

  if (
    type.isMedical &&
    docs.some(
      (d) => approvedByEndOfDay(d, endOfDay) && covers(d, date) && d.medicalResult === 'UNFIT',
    )
  ) {
    return blocking('MEDICAL_NOT_FIT');
  }
  const waiting = (d: EligibilityDocument) =>
    covers(d, date) &&
    (d.status === 'PENDING_REVIEW' || (d.approvedAt !== null && !approvedByEndOfDay(d, endOfDay)));
  if (docs.some(waiting)) return blocking('PENDING_REVIEW');
  // EXPIRED only for a document that was valid at some point before D and ran out: its expiry is
  // before D and it was approved by the end of D, or never approved (swept by the job, or pending
  // and about to be). A document issued after D never was valid for D, so it says nothing about D.
  const expiredBy = (d: EligibilityDocument) =>
    d.status !== 'REJECTED' &&
    d.expiryDate < date &&
    (d.approvedAt === null || approvedByEndOfDay(d, endOfDay));
  if (docs.some(expiredBy)) return blocking('EXPIRED');
  if (docs.some((d) => d.status === 'REJECTED' && d.issueDate <= date)) {
    return blocking('REJECTED');
  }
  return blocking('MISSING');
}

/** Evaluates each required type against the documents of ONE subject (the employee, or the company). */
export function evaluateRequirements(
  required: readonly RequiredType[],
  docs: readonly EligibilityDocument[],
  when: EvaluationDate,
): EligibilityRequirementDto[] {
  return required.map((r) => evaluateOne(r, docs, when));
}

export interface EligibilitySummary {
  eligible: boolean;
  status: EligibilityStatus;
  /** Null when eligible. */
  reason: EligibilityReason | null;
  blockedByCompany: boolean;
  blockingCount: number;
  /** COMPANY-scope requirements first, then EMPLOYEE-scope. */
  requirements: EligibilityRequirementDto[];
}

/**
 * Binary outcome: eligible iff the employee and the client are active and nothing blocks. The
 * company results are the same for every employee of a client, so the matrix computes them once.
 */
export function summarizeEligibility(input: {
  employeeActive: boolean;
  clientActive: boolean;
  employeeResults: readonly EligibilityRequirementDto[];
  companyResults: readonly EligibilityRequirementDto[];
}): EligibilitySummary {
  const requirements = [...input.companyResults, ...input.employeeResults];
  const blocking = requirements.filter((r) => r.status === 'BLOCKING');
  const eligible = input.employeeActive && input.clientActive && blocking.length === 0;
  const topRequirementReason = blocking[0]?.reason ?? null;
  const reason: EligibilityReason | null = !input.employeeActive
    ? 'EMPLOYEE_INACTIVE'
    : !input.clientActive
      ? 'CLIENT_INACTIVE'
      : topRequirementReason;
  return {
    eligible,
    status: eligible ? 'ELIGIBLE' : 'INELIGIBLE',
    reason,
    blockedByCompany: input.companyResults.some((r) => r.status === 'BLOCKING'),
    blockingCount: blocking.length,
    requirements,
  };
}
