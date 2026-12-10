import { describe, expect, it } from 'vitest';
import {
  bestCurrentDocuments,
  isCurrentlyValid,
  isSuperseded,
  type CoverageDocument,
} from '../../src/documents/current-documents.js';

const today = '2026-12-09';
const doc = (overrides: Partial<CoverageDocument> & { id: string }): CoverageDocument => ({
  employeeId: 'emp-1',
  documentTypeId: 'type-art',
  status: 'APPROVED',
  expiryDate: '2027-06-01',
  ...overrides,
});

describe('isCurrentlyValid', () => {
  it('is true only for APPROVED documents whose expiry is today or later', () => {
    expect(isCurrentlyValid(doc({ id: 'a', expiryDate: today }), today)).toBe(true);
    expect(isCurrentlyValid(doc({ id: 'b', expiryDate: '2026-12-08' }), today)).toBe(false);
    expect(isCurrentlyValid(doc({ id: 'c', status: 'PENDING_REVIEW' }), today)).toBe(false);
    expect(isCurrentlyValid(doc({ id: 'd', status: 'EXPIRED' }), today)).toBe(false);
  });
});

describe('bestCurrentDocuments', () => {
  it('keeps, per employee and type, the valid document that lasts the longest', () => {
    const short = doc({ id: 'short', expiryDate: '2027-01-01' });
    const long = doc({ id: 'long', expiryDate: '2027-12-01' });
    const otherType = doc({ id: 'course', documentTypeId: 'type-course' });
    const otherEmployee = doc({ id: 'other', employeeId: 'emp-2', expiryDate: '2026-12-20' });
    const pendingLonger = doc({
      id: 'pending',
      status: 'PENDING_REVIEW',
      expiryDate: '2030-01-01',
    });

    const best = bestCurrentDocuments(
      [short, long, otherType, otherEmployee, pendingLonger],
      today,
    );

    expect([...best.values()].map((d) => d.id).sort()).toEqual(['course', 'long', 'other']);
  });

  it('groups company documents (no employee) by type only', () => {
    const a = doc({
      id: 'a',
      employeeId: null,
      documentTypeId: 'policy',
      expiryDate: '2027-01-01',
    });
    const b = doc({
      id: 'b',
      employeeId: null,
      documentTypeId: 'policy',
      expiryDate: '2027-03-01',
    });
    expect([...bestCurrentDocuments([a, b], today).values()].map((d) => d.id)).toEqual(['b']);
  });
});

describe('isSuperseded', () => {
  const valid = doc({ id: 'new', expiryDate: '2027-12-01' });
  const best = bestCurrentDocuments([valid], today);

  it('is true when a valid document of the same employee and type lasts longer', () => {
    expect(
      isSuperseded(doc({ id: 'old', status: 'EXPIRED', expiryDate: '2026-11-01' }), best),
    ).toBe(true);
    expect(isSuperseded(doc({ id: 'soon', expiryDate: '2026-12-15' }), best)).toBe(true);
  });

  it('is false for the best document itself, for a tie, and for another employee or type', () => {
    expect(isSuperseded(valid, best)).toBe(false);
    expect(isSuperseded(doc({ id: 'tie', expiryDate: '2027-12-01' }), best)).toBe(false);
    expect(isSuperseded(doc({ id: 'x', employeeId: 'emp-2', status: 'EXPIRED' }), best)).toBe(
      false,
    );
    expect(isSuperseded(doc({ id: 'y', documentTypeId: 'other', status: 'EXPIRED' }), best)).toBe(
      false,
    );
  });
});
