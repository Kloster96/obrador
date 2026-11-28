import { describe, expect, it } from 'vitest';
import { ROLES, healthResponseSchema, roleSchema } from '../src/index.js';

describe('shared package', () => {
  it('exposes the five system roles', () => {
    expect(Object.keys(ROLES).sort()).toEqual(['ADMIN', 'HSE', 'SERVICE', 'SUPERVISOR', 'VIEWER']);
  });

  it('validates roles with zod', () => {
    expect(roleSchema.safeParse('ADMIN').success).toBe(true);
    expect(roleSchema.safeParse('ROOT').success).toBe(false);
  });

  it('validates the health response shape', () => {
    expect(healthResponseSchema.safeParse({ status: 'ok', uptimeSeconds: 1 }).success).toBe(true);
    expect(healthResponseSchema.safeParse({ status: 'down', uptimeSeconds: 1 }).success).toBe(
      false,
    );
  });
});
