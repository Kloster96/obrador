import { describe, expect, it } from 'vitest';
import {
  eligibilityMatrixQuerySchema,
  employeeEligibilityQuerySchema,
  ELIGIBILITY_REASONS,
} from '../src/index.js';

const CLIENT = '3f2b6d0e-0000-4000-8000-000000000001';

describe('employeeEligibilityQuerySchema', () => {
  it('needs a client id and accepts an optional real date', () => {
    expect(employeeEligibilityQuerySchema.parse({ clientId: CLIENT })).toEqual({
      clientId: CLIENT,
    });
    expect(
      employeeEligibilityQuerySchema.parse({ clientId: CLIENT, date: '2026-12-01' }).date,
    ).toBe('2026-12-01');
  });

  it('rejects a missing client, bad dates and unknown keys', () => {
    for (const bad of [
      {},
      { clientId: 'x' },
      { clientId: CLIENT, date: '2026-02-30' },
      { clientId: CLIENT, date: 'today' },
      { clientId: CLIENT, extra: '1' },
    ]) {
      expect(employeeEligibilityQuerySchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('eligibilityMatrixQuerySchema', () => {
  it('defaults paging and excludes inactive employees', () => {
    expect(eligibilityMatrixQuerySchema.parse({})).toEqual({
      page: 1,
      limit: 20,
      includeInactive: false,
    });
  });

  it('caps the limit at 100 and parses the flags', () => {
    expect(
      eligibilityMatrixQuerySchema.parse({
        limit: '500',
        includeInactive: 'true',
        clientId: CLIENT,
      }),
    ).toMatchObject({ limit: 100, includeInactive: true, clientId: CLIENT });
  });

  it('rejects unknown keys and bad dates', () => {
    expect(eligibilityMatrixQuerySchema.safeParse({ foo: 1 }).success).toBe(false);
    expect(eligibilityMatrixQuerySchema.safeParse({ date: '2026-13-01' }).success).toBe(false);
  });
});

describe('reasons', () => {
  it('has no duplicates', () => {
    expect(new Set(ELIGIBILITY_REASONS).size).toBe(ELIGIBILITY_REASONS.length);
  });
});
