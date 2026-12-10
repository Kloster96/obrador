import { ROLES, type Role } from './roles.js';

const { ADMIN, HSE, SUPERVISOR, VIEWER } = ROLES;
const EVERY_HUMAN_ROLE = [ADMIN, HSE, SUPERVISOR, VIEWER] as const;

/**
 * Permission matrix (action -> roles allowed). Single source of truth for the API middleware
 * `requirePermission(action)` and, later, for hiding UI. Roles not listed are denied; SERVICE
 * (machine accounts, phase 6) has no permission yet. Documented in docs/seguridad.md.
 */
export const PERMISSIONS = {
  // Own account
  'auth.me': EVERY_HUMAN_ROLE,
  'auth.change-password': EVERY_HUMAN_ROLE,
  'sessions.read-own': EVERY_HUMAN_ROLE,
  'sessions.revoke-own': EVERY_HUMAN_ROLE,
  // User administration
  'users.read': [ADMIN],
  'users.create': [ADMIN],
  'users.update': [ADMIN],
  'users.deactivate': [ADMIN],
  'users.recovery-link': [ADMIN],
  'users.revoke-sessions': [ADMIN],
  'users.unlock': [ADMIN],
  // Active SUPERVISORs of the organization (id and names only), to pick one for an employee.
  'supervisors.read': [ADMIN, HSE],
  // Clients (the companies the contractor works for)
  'clients.read': EVERY_HUMAN_ROLE,
  'clients.create': [ADMIN],
  // Employees. SUPERVISOR reads only the employees assigned to them (object-level rule in the
  // service), and DNI/CUIL come masked for SUPERVISOR and VIEWER.
  'employees.read': EVERY_HUMAN_ROLE,
  'employees.create': [ADMIN, HSE],
  'employees.update': [ADMIN, HSE],
  'employees.deactivate': [ADMIN, HSE],
  // Employees without supervisor (e.g. theirs was deactivated), to reassign them.
  'employees.read-unassigned': [ADMIN, HSE],
  // Document types (the catalogue of documents the organization asks for). `scope` and
  // `isMedical` never change after creation.
  'document-types.read': EVERY_HUMAN_ROLE,
  'document-types.create': [ADMIN, HSE],
  'document-types.update': [ADMIN, HSE],
  'document-types.deactivate': [ADMIN, HSE],
  // Which document types each client requires.
  'client-requirements.read': EVERY_HUMAN_ROLE,
  'client-requirements.manage': [ADMIN, HSE],
  // Documents of employees. SUPERVISOR acts only on their own crew (object-level rule in the
  // service). VIEWER sees metadata but cannot download files.
  'employee-documents.read': EVERY_HUMAN_ROLE,
  'employee-documents.upload': [ADMIN, HSE, SUPERVISOR],
  'employee-documents.download': [ADMIN, HSE, SUPERVISOR],
  // Documents of the company itself (insurance, ART...). A SUPERVISOR can see them, not upload them.
  'company-documents.read': EVERY_HUMAN_ROLE,
  'company-documents.upload': [ADMIN, HSE],
  'company-documents.download': [ADMIN, HSE],
  // Review (approve / reject) of uploaded documents. Only a PENDING_REVIEW document can be reviewed.
  'employee-documents.review': [ADMIN, HSE],
  'company-documents.review': [ADMIN, HSE],
  // Work queues of the reviewers: what waits for review, and what is about to expire (or did).
  'documents.review-queue': [ADMIN, HSE],
  'documents.expiring': [ADMIN, HSE],
  // Eligibility (habilitación) of an employee for a client, and the employees x clients matrix.
  // SUPERVISOR only reaches their own crew (object-level rule in the service). Read-only, not audited.
  'eligibility.read': EVERY_HUMAN_ROLE,
  'eligibility.matrix': EVERY_HUMAN_ROLE,
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role, permission: Permission): boolean {
  const allowed = (PERMISSIONS as Record<string, readonly Role[] | undefined>)[permission];
  return allowed !== undefined && allowed.includes(role);
}
