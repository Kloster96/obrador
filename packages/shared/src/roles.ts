/** Roles known by the system. SERVICE is reserved for machine accounts (n8n). */
export const ROLES = {
  ADMIN: 'ADMIN',
  HSE: 'HSE',
  SUPERVISOR: 'SUPERVISOR',
  VIEWER: 'VIEWER',
  SERVICE: 'SERVICE',
} as const;

export type Role = (typeof ROLES)[keyof typeof ROLES];

export const ROLE_VALUES = Object.values(ROLES) as [Role, ...Role[]];
