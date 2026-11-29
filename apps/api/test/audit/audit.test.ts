import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createAuditService, sanitizeAuditData } from '../../src/audit/audit-service.js';
import { disconnectTestPrisma, getTestPrisma, resetDatabase } from '../support/test-db.js';
import { createOrgWithUser } from '../support/factories.js';

describe('sanitizeAuditData', () => {
  it('keeps only allowlisted fields', () => {
    expect(
      sanitizeAuditData({
        email: 'a@example.test',
        role: 'ADMIN',
        isActive: false,
        passwordHash: '$argon2id$secret',
        tokenHash: 'abc',
        token: 'raw',
        refreshToken: 'raw',
        secret: 's',
        password: 'p',
      }),
    ).toEqual({ email: 'a@example.test', role: 'ADMIN', isActive: false });
  });

  it('drops nested objects and arrays, even under allowed names', () => {
    expect(sanitizeAuditData({ email: { nested: 'x' }, role: ['ADMIN'], isActive: true })).toEqual({
      isActive: true,
    });
  });

  it('serializes dates and returns undefined when nothing is left', () => {
    const lockedUntil = new Date('2026-11-29T12:15:00.000Z');
    expect(sanitizeAuditData({ lockedUntil })).toEqual({ lockedUntil: lockedUntil.toISOString() });
    expect(sanitizeAuditData({ passwordHash: 'x' })).toBeUndefined();
    expect(sanitizeAuditData(undefined)).toBeUndefined();
  });

  it('truncates very long strings', () => {
    const result = sanitizeAuditData({ userAgent: 'x'.repeat(1000) });
    expect((result?.userAgent as string).length).toBeLessThanOrEqual(255);
  });
});

describe('audit service', () => {
  const db = getTestPrisma();
  const audit = createAuditService(db);

  beforeEach(resetDatabase);
  afterAll(disconnectTestPrisma);

  it('writes a row with the sanitized snapshot, ip and user agent', async () => {
    const { organizationId, userId } = await createOrgWithUser(db, 'audit');
    await audit.record({
      organizationId,
      actorUserId: userId,
      action: 'AUTH_LOGIN_SUCCESS',
      entityType: 'User',
      entityId: userId,
      after: { email: 'a@example.test', passwordHash: 'must-not-persist' },
      ip: '203.0.113.7',
      userAgent: 'vitest-agent',
    });

    const rows = await db.auditLog.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId,
      actorUserId: userId,
      action: 'AUTH_LOGIN_SUCCESS',
      entityType: 'User',
      entityId: userId,
      ip: '203.0.113.7',
      before: null,
    });
    expect(rows[0]?.after).toEqual({ email: 'a@example.test', userAgent: 'vitest-agent' });
    expect(JSON.stringify(rows[0])).not.toContain('must-not-persist');
  });

  it('accepts a null organization (failed login for an unknown email)', async () => {
    await audit.record({
      organizationId: null,
      action: 'AUTH_LOGIN_FAILURE',
      entityType: 'User',
      entityId: 'unknown',
    });
    const [row] = await db.auditLog.findMany();
    expect(row).toMatchObject({ organizationId: null, actorUserId: null });
  });
});
