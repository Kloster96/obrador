import { describe, expect, it } from 'vitest';
import { MAX_PAGE, MAX_PAGE_SIZE, paginationQuerySchema } from '../src/index.js';

describe('paginationQuerySchema', () => {
  it('defaults to page 1 and 20 items', () => {
    expect(paginationQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
  });

  it('coerces query-string values', () => {
    expect(paginationQuerySchema.parse({ page: '3', limit: '50' })).toEqual({ page: 3, limit: 50 });
  });

  it('caps the limit at the hard maximum instead of failing', () => {
    expect(MAX_PAGE_SIZE).toBe(100);
    expect(paginationQuerySchema.parse({ limit: '100000' }).limit).toBe(100);
  });

  it('rejects non-positive, fractional or non-numeric values and unknown keys', () => {
    for (const bad of [
      { limit: '0' },
      { limit: '-5' },
      { page: '0' },
      { limit: '1.5' },
      { limit: 'abc' },
    ]) {
      expect(paginationQuerySchema.safeParse(bad).success).toBe(false);
    }
    expect(paginationQuerySchema.safeParse({ limit: '10', sort: 'x' }).success).toBe(false);
  });

  it('accepts the last page and rejects a page beyond the maximum (including 32-bit overflow)', () => {
    expect(paginationQuerySchema.parse({ page: String(MAX_PAGE) }).page).toBe(MAX_PAGE);
    for (const page of [MAX_PAGE + 1, 2 ** 31, 1e12]) {
      expect(paginationQuerySchema.safeParse({ page: String(page) }).success).toBe(false);
    }
  });
});
