import type { PrismaClient } from '../db/client.js';

/**
 * Audit trail writer.
 *
 * It uses the UNSCOPED client on purpose (listed in test/unscoped-client-guard.test.ts): events
 * such as a failed login for an unknown email have no organization, and a scoped client would
 * force one. The caller always passes the organizationId explicitly (or null).
 */

export const AUDIT_ACTIONS = [
  'AUTH_LOGIN_SUCCESS',
  'AUTH_LOGIN_FAILURE',
  'AUTH_ACCOUNT_LOCKED',
  'AUTH_ACCOUNT_UNLOCKED',
  'AUTH_REFRESH_REUSE_DETECTED',
  'AUTH_REFRESH_GRACE_USED',
  'AUTH_LOGOUT',
  'AUTH_PASSWORD_CHANGED',
  'AUTH_USER_CREATED',
  /** POST /api/users hit an existing email. Actor only: the probed email is never stored. */
  'AUTH_USER_CREATE_CONFLICT',
  'AUTH_USER_UPDATED',
  'AUTH_ROLE_CHANGED',
  'AUTH_USER_DEACTIVATED',
  'AUTH_USER_ACTIVATED',
  'AUTH_INVITE_ACCEPTED',
  'AUTH_PASSWORD_RESET_REQUESTED',
  'AUTH_PASSWORD_RESET_COMPLETED',
  'AUTH_SESSIONS_REVOKED',
  'CLIENT_CREATED',
  'EMPLOYEE_CREATED',
  'EMPLOYEE_UPDATED',
  'EMPLOYEE_DEACTIVATED',
  'EMPLOYEE_ACTIVATED',
  /** The employee's SUPERVISOR was deactivated or changed role: `supervisorId` became null. */
  'EMPLOYEE_SUPERVISOR_UNASSIGNED',
  'DOCUMENT_TYPE_CREATED',
  'DOCUMENT_TYPE_UPDATED',
  'DOCUMENT_TYPE_DEACTIVATED',
  'DOCUMENT_TYPE_ACTIVATED',
  'CLIENT_REQUIREMENT_ADDED',
  'CLIENT_REQUIREMENT_REMOVED',
  'EMPLOYEE_DOCUMENT_UPLOADED',
  'COMPANY_DOCUMENT_UPLOADED',
  /** A presigned download URL was issued (the access trail of personal documents). */
  'EMPLOYEE_DOCUMENT_DOWNLOAD_LINK_ISSUED',
  'COMPANY_DOCUMENT_DOWNLOAD_LINK_ISSUED',
  /** A reviewer approved or rejected a PENDING_REVIEW document. */
  'EMPLOYEE_DOCUMENT_APPROVED',
  'EMPLOYEE_DOCUMENT_REJECTED',
  'COMPANY_DOCUMENT_APPROVED',
  'COMPANY_DOCUMENT_REJECTED',
  /** The expiry job marked documents of one organization as EXPIRED (one row per organization and run). */
  'DOCUMENTS_EXPIRED',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * Only these keys may appear in before/after snapshots. Anything else (password hashes, tokens,
 * secrets, whole rows) is dropped. Adding a key here is a review-worthy decision.
 */
const ALLOWED_FIELDS = new Set([
  'id',
  'email',
  'firstName',
  'lastName',
  'role',
  'isActive',
  'lockedUntil',
  'familyId',
  'reason',
  'sessionsRevoked',
  'userAgent',
  // Clients (a company: its name and CUIT are business data, not personal data)
  'name',
  'taxId',
  'active',
  // Employees. NEVER add dni or cuil here: personal data stays out of the audit trail.
  'fileNumber',
  'category',
  'position',
  'hireDate',
  'supervisorId',
  // Document types (business configuration)
  'scope',
  'defaultValidityDays',
  'requiresReview',
  'mandatoryForAll',
  'isMedical',
  // Client requirements (which client requires which document type)
  'clientId',
  'documentTypeId',
  // Documents: metadata only. NEVER add file contents, the storage key or the hash.
  'employeeId',
  'status',
  'mimeType',
  'sizeBytes',
  'issueDate',
  'expiryDate',
  'medicalResult',
  // Review: who uploaded, and whether the reviewer is the same person (self-review is visible).
  'uploadedById',
  'selfReview',
  // Expiry job summary (counts and the organization's "today"; no document data)
  'expiredEmployeeDocuments',
  'expiredCompanyDocuments',
  'today',
]);

const MAX_STRING_LENGTH = 255;

type Snapshot = Record<string, string | number | boolean | null>;

export function sanitizeAuditData(data: Record<string, unknown> | undefined): Snapshot | undefined {
  if (!data) return undefined;
  const clean: Snapshot = {};
  for (const [key, value] of Object.entries(data)) {
    if (!ALLOWED_FIELDS.has(key)) continue;
    if (value instanceof Date) clean[key] = value.toISOString();
    else if (typeof value === 'string') clean[key] = value.slice(0, MAX_STRING_LENGTH);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null)
      clean[key] = value;
    // objects and arrays are dropped: a snapshot is flat by design
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

export interface AuditEvent {
  organizationId: string | null;
  actorUserId?: string | null;
  action: AuditAction;
  entityType: string;
  entityId: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  /**
   * Client IP (req.ip). Behind a reverse proxy it is only the real client when Express
   * `trust proxy` is configured for that proxy; otherwise it is the proxy address.
   */
  ip?: string | null;
  /** Stored inside `after` (the AuditLog table has no dedicated column). */
  userAgent?: string | null;
}

export interface AuditService {
  record(event: AuditEvent): Promise<void>;
}

export function createAuditService(prisma: PrismaClient): AuditService {
  return {
    async record(event) {
      const after = sanitizeAuditData({
        ...event.after,
        ...(event.userAgent ? { userAgent: event.userAgent } : {}),
      });
      const before = sanitizeAuditData(event.before);
      await prisma.auditLog.create({
        data: {
          organizationId: event.organizationId,
          actorUserId: event.actorUserId ?? null,
          action: event.action,
          entityType: event.entityType,
          entityId: event.entityId,
          ...(before ? { before } : {}),
          ...(after ? { after } : {}),
          ip: event.ip ?? null,
        },
      });
    },
  };
}
