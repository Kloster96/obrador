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
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role, permission: Permission): boolean {
  const allowed = (PERMISSIONS as Record<string, readonly Role[] | undefined>)[permission];
  return allowed !== undefined && allowed.includes(role);
}
