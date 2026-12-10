import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/http/errors.js';
import {
  buildDownloadFileName,
  initialStatus,
  resolveDates,
  slugify,
} from '../../src/documents/upload-rules.js';

const catchError = (fn: () => unknown): AppError => {
  try {
    fn();
  } catch (err) {
    return err as AppError;
  }
  throw new Error('expected an error');
};

describe('resolveDates', () => {
  const today = '2026-12-10';

  it('uses the given expiry when it is on or after the issue date', () => {
    expect(
      resolveDates({ issueDate: '2026-12-01', expiryDate: '2027-01-01', today }, null),
    ).toEqual({ issueDate: '2026-12-01', expiryDate: '2027-01-01' });
    // Same day is allowed.
    expect(
      resolveDates({ issueDate: '2026-12-01', expiryDate: '2026-12-01', today }, null).expiryDate,
    ).toBe('2026-12-01');
  });

  it('computes the expiry from the type default validity when it is absent: exactly N days', () => {
    // Valid THROUGH the expiry date, so N days of validity end on issue + N - 1.
    expect(resolveDates({ issueDate: '2026-12-01', today }, 365).expiryDate).toBe('2027-11-30');
    expect(resolveDates({ issueDate: '2026-12-01', today }, 30).expiryDate).toBe('2026-12-30');
  });

  it('gives a 1-day validity only the issue day itself', () => {
    expect(resolveDates({ issueDate: '2026-12-10', today }, 1).expiryDate).toBe('2026-12-10');
    expect(resolveDates({ issueDate: '2026-12-09', today }, 2).expiryDate).toBe('2026-12-10');
  });

  it('counts calendar days across a leap year (365 days from Jan 1, 2028 end on Dec 30)', () => {
    expect(resolveDates({ issueDate: '2028-01-01', today: '2028-01-01' }, 365).expiryDate).toBe(
      '2028-12-30',
    );
  });

  it('prefers an explicit expiry over the default validity', () => {
    expect(
      resolveDates({ issueDate: '2026-12-01', expiryDate: '2026-12-20', today }, 365).expiryDate,
    ).toBe('2026-12-20');
  });

  it('requires an expiry when the type has no default validity (422 EXPIRY_DATE_REQUIRED)', () => {
    const err = catchError(() => resolveDates({ issueDate: '2026-12-01', today }, null));
    expect(err.status).toBe(422);
    expect(err.code).toBe('EXPIRY_DATE_REQUIRED');
  });

  it('rejects an expiry before the issue date (422 EXPIRY_BEFORE_ISSUE)', () => {
    const err = catchError(() =>
      resolveDates({ issueDate: '2026-12-05', expiryDate: '2026-12-04', today }, 365),
    );
    expect(err.status).toBe(422);
    expect(err.code).toBe('EXPIRY_BEFORE_ISSUE');
  });

  it('rejects an issue date after today (422 ISSUE_DATE_IN_FUTURE) but accepts today', () => {
    const err = catchError(() =>
      resolveDates({ issueDate: '2026-12-11', expiryDate: '2027-12-11', today }, null),
    );
    expect(err.status).toBe(422);
    expect(err.code).toBe('ISSUE_DATE_IN_FUTURE');
    expect(resolveDates({ issueDate: '2026-12-10', today }, 10).expiryDate).toBe('2026-12-19');
  });
});

describe('initialStatus', () => {
  it('is PENDING_REVIEW for a SUPERVISOR even when the type needs no review', () => {
    expect(initialStatus('SUPERVISOR', false)).toBe('PENDING_REVIEW');
    expect(initialStatus('SUPERVISOR', true)).toBe('PENDING_REVIEW');
  });

  it('follows requiresReview for the other roles', () => {
    expect(initialStatus('ADMIN', true)).toBe('PENDING_REVIEW');
    expect(initialStatus('HSE', false)).toBe('APPROVED');
    expect(initialStatus('ADMIN', false)).toBe('APPROVED');
  });

  it('is EXPIRED when the expiry is already past, whatever the role or the type', () => {
    expect(initialStatus('ADMIN', false, true)).toBe('EXPIRED');
    expect(initialStatus('HSE', true, true)).toBe('EXPIRED');
    expect(initialStatus('SUPERVISOR', true, true)).toBe('EXPIRED');
  });
});

describe('slugify and buildDownloadFileName', () => {
  it('lowercases, strips accents and collapses everything else to dashes', () => {
    expect(slugify('Apto médico / Altura (2026)')).toBe('apto-medico-altura-2026');
    expect(slugify('ÑANDÚ  ART')).toBe('nandu-art');
  });

  it('falls back to "documento" when nothing usable remains', () => {
    expect(slugify('***')).toBe('documento');
    expect(slugify('日本語')).toBe('documento');
  });

  it('builds <type-slug>-<reference>.<ext> and is always ASCII-safe', () => {
    expect(buildDownloadFileName('Seguro ART', 'L-0042', 'pdf')).toBe('seguro-art-l-0042.pdf');
    const nasty = buildDownloadFileName('A"; filename=evil\r\n', '../../x y"', 'jpg');
    expect(nasty).toMatch(/^[a-z0-9.-]+$/);
    expect(nasty.endsWith('.jpg')).toBe(true);
  });
});
