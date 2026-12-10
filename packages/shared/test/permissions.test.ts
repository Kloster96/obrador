import { describe, expect, it } from 'vitest';
import { PERMISSIONS, ROLES, hasPermission, type Permission } from '../src/index.js';

const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

describe('permission matrix (role x action)', () => {
  it('lets ADMIN do everything in the matrix', () => {
    for (const permission of ALL_PERMISSIONS) {
      expect(hasPermission(ROLES.ADMIN, permission)).toBe(true);
    }
  });

  it('restricts user management to ADMIN', () => {
    const adminOnly: Permission[] = [
      'users.read',
      'users.create',
      'users.update',
      'users.deactivate',
      'users.recovery-link',
      'users.revoke-sessions',
    ];
    for (const permission of adminOnly) {
      expect(hasPermission(ROLES.ADMIN, permission)).toBe(true);
      for (const role of [ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER, ROLES.SERVICE]) {
        expect(hasPermission(role, permission), `${role} ${permission}`).toBe(false);
      }
    }
  });

  it('lets only ADMIN create clients, while every human role reads them', () => {
    expect(hasPermission(ROLES.ADMIN, 'clients.create')).toBe(true);
    for (const role of [ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER, ROLES.SERVICE]) {
      expect(hasPermission(role, 'clients.create'), `${role} clients.create`).toBe(false);
    }
    for (const role of [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER]) {
      expect(hasPermission(role, 'clients.read'), `${role} clients.read`).toBe(true);
    }
    expect(hasPermission(ROLES.SERVICE, 'clients.read')).toBe(false);
  });

  it('lets ADMIN and HSE manage employees, and every human role read them', () => {
    for (const permission of [
      'employees.create',
      'employees.update',
      'employees.deactivate',
    ] as const) {
      for (const role of [ROLES.ADMIN, ROLES.HSE]) {
        expect(hasPermission(role, permission), `${role} ${permission}`).toBe(true);
      }
      for (const role of [ROLES.SUPERVISOR, ROLES.VIEWER, ROLES.SERVICE]) {
        expect(hasPermission(role, permission), `${role} ${permission}`).toBe(false);
      }
    }
    for (const role of [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER]) {
      expect(hasPermission(role, 'employees.read'), `${role} employees.read`).toBe(true);
    }
    expect(hasPermission(ROLES.SERVICE, 'employees.read')).toBe(false);
  });

  it('lets ADMIN and HSE manage document types, and every human role read them', () => {
    for (const permission of [
      'document-types.create',
      'document-types.update',
      'document-types.deactivate',
    ] as const) {
      for (const role of [ROLES.ADMIN, ROLES.HSE]) {
        expect(hasPermission(role, permission), `${role} ${permission}`).toBe(true);
      }
      for (const role of [ROLES.SUPERVISOR, ROLES.VIEWER, ROLES.SERVICE]) {
        expect(hasPermission(role, permission), `${role} ${permission}`).toBe(false);
      }
    }
    for (const role of [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER]) {
      expect(hasPermission(role, 'document-types.read'), `${role} document-types.read`).toBe(true);
    }
    expect(hasPermission(ROLES.SERVICE, 'document-types.read')).toBe(false);
  });

  it('lets ADMIN and HSE manage client requirements, and every human role read them', () => {
    for (const role of [ROLES.ADMIN, ROLES.HSE]) {
      expect(hasPermission(role, 'client-requirements.manage'), role).toBe(true);
    }
    for (const role of [ROLES.SUPERVISOR, ROLES.VIEWER, ROLES.SERVICE]) {
      expect(hasPermission(role, 'client-requirements.manage'), role).toBe(false);
    }
    for (const role of [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER]) {
      expect(hasPermission(role, 'client-requirements.read'), role).toBe(true);
    }
    expect(hasPermission(ROLES.SERVICE, 'client-requirements.read')).toBe(false);
  });

  it('lets only ADMIN and HSE list supervisors and the employees without one', () => {
    for (const permission of ['supervisors.read', 'employees.read-unassigned'] as const) {
      for (const role of [ROLES.ADMIN, ROLES.HSE]) {
        expect(hasPermission(role, permission), `${role} ${permission}`).toBe(true);
      }
      for (const role of [ROLES.SUPERVISOR, ROLES.VIEWER, ROLES.SERVICE]) {
        expect(hasPermission(role, permission), `${role} ${permission}`).toBe(false);
      }
    }
  });

  it('gives every human role self-service actions', () => {
    const selfService: Permission[] = [
      'auth.me',
      'auth.change-password',
      'sessions.read-own',
      'sessions.revoke-own',
    ];
    for (const role of [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER]) {
      for (const permission of selfService) {
        expect(hasPermission(role, permission), `${role} ${permission}`).toBe(true);
      }
    }
  });

  it('denies the machine role SERVICE everything in this phase', () => {
    for (const permission of ALL_PERMISSIONS) {
      expect(hasPermission(ROLES.SERVICE, permission)).toBe(false);
    }
  });

  it('denies unknown actions and roles (fail closed)', () => {
    expect(hasPermission('ADMIN', 'nope.nothing' as Permission)).toBe(false);
    expect(hasPermission('ROOT' as never, 'users.read')).toBe(false);
  });
  it('gives each role the document permissions the author approved', () => {
    const matrix = {
      'employee-documents.read': [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER],
      'employee-documents.upload': [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR],
      'employee-documents.download': [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR],
      'company-documents.read': [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER],
      'company-documents.upload': [ROLES.ADMIN, ROLES.HSE],
      'company-documents.download': [ROLES.ADMIN, ROLES.HSE],
      'employee-documents.review': [ROLES.ADMIN, ROLES.HSE],
      'company-documents.review': [ROLES.ADMIN, ROLES.HSE],
      'documents.review-queue': [ROLES.ADMIN, ROLES.HSE],
      'documents.expiring': [ROLES.ADMIN, ROLES.HSE],
      'eligibility.read': [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER],
      'eligibility.matrix': [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER],
    } as const;
    const everyRole = [ROLES.ADMIN, ROLES.HSE, ROLES.SUPERVISOR, ROLES.VIEWER, ROLES.SERVICE];
    for (const [permission, allowed] of Object.entries(matrix)) {
      for (const role of everyRole) {
        expect(hasPermission(role, permission as Permission), `${role} ${permission}`).toBe(
          (allowed as readonly string[]).includes(role),
        );
      }
    }
  });
});
