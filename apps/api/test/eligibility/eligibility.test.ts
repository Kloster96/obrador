import { describe, expect, it } from 'vitest';
import {
  evaluateRequirements,
  requiredTypes,
  summarizeEligibility,
  type EligibilityDocument,
  type EligibilityType,
} from '../../src/eligibility/eligibility.js';
import { endOfDayInTimeZone } from '../../src/time/today-in-time-zone.js';

const BA = 'America/Argentina/Buenos_Aires';
const D = '2026-12-05';
/** Last millisecond of D in Buenos Aires: 2026-12-06T02:59:59.999Z. */
const END = endOfDayInTimeZone(D, BA);

const type = (id: string, extra: Partial<EligibilityType> = {}): EligibilityType => ({
  id,
  name: `Tipo ${id}`,
  scope: 'EMPLOYEE',
  isMedical: false,
  active: true,
  mandatoryForAll: false,
  ...extra,
});

const doc = (typeId: string, extra: Partial<EligibilityDocument> = {}): EligibilityDocument => ({
  documentTypeId: typeId,
  status: 'APPROVED',
  issueDate: '2026-11-01',
  expiryDate: '2027-11-01',
  approvedAt: new Date('2026-11-02T15:00:00Z'),
  medicalResult: null,
  ...extra,
});

const run = (t: EligibilityType, docs: EligibilityDocument[], date = D) => {
  const [required] = requiredTypes({ clientTypeIds: [t.id], types: [t] });
  return evaluateRequirements([required!], docs, {
    date,
    endOfDay: endOfDayInTimeZone(date, BA),
  })[0]!;
};

describe('a single requirement: validity rule', () => {
  const T = type('a');
  const cases: [string, EligibilityDocument[], string, string?][] = [
    ['approved and in date', [doc('a')], 'OK'],
    [
      'approved, then expired by the job: still OK for a past date inside its validity',
      [doc('a', { status: 'EXPIRED', expiryDate: '2026-12-10' })],
      'OK',
    ],
    ['expiry == D is valid (valid THROUGH the expiry date)', [doc('a', { expiryDate: D })], 'OK'],
    ['issue == D is valid', [doc('a', { issueDate: D })], 'OK'],
    [
      'approvedAt later the same day D in org time zone (UTC says next day)',
      [doc('a', { approvedAt: new Date('2026-12-06T02:30:00Z') })],
      'OK',
    ],
    [
      'approvedAt on the next local day does not enable D (even if issued before)',
      [doc('a', { approvedAt: new Date('2026-12-06T03:00:00Z') })],
      'PENDING_REVIEW',
    ],
    [
      'approved well after D, issued before D: does not enable D',
      [doc('a', { approvedAt: new Date('2026-12-20T12:00:00Z') })],
      'PENDING_REVIEW',
    ],
    [
      'approved doc issued after D only: it never was valid for D, so MISSING (not EXPIRED)',
      [doc('a', { issueDate: '2026-12-06' })],
      'MISSING',
    ],
    [
      'past D before the first document was issued is MISSING',
      [
        doc('a'),
        doc('a', { status: 'EXPIRED', issueDate: '2025-11-01', expiryDate: '2026-10-31' }),
      ],
      'MISSING',
      '2025-06-01',
    ],
    [
      'pending renewal issued after D plus an old approved doc expired before D: EXPIRED (the old one)',
      [
        doc('a', { status: 'EXPIRED', issueDate: '2025-11-01', expiryDate: '2026-12-01' }),
        doc('a', { status: 'PENDING_REVIEW', approvedAt: null, issueDate: '2026-12-08' }),
      ],
      'EXPIRED',
    ],
    [
      'pending doc issued after D only is MISSING',
      [doc('a', { status: 'PENDING_REVIEW', approvedAt: null, issueDate: '2026-12-08' })],
      'MISSING',
    ],
    [
      'rejected doc plus an approved one issued after D: REJECTED',
      [doc('a', { status: 'REJECTED', approvedAt: null }), doc('a', { issueDate: '2026-12-08' })],
      'REJECTED',
    ],
    ['D after expiry', [doc('a', { expiryDate: '2026-12-04' })], 'EXPIRED'],
    [
      'approved then expired, D after its expiry',
      [doc('a', { status: 'EXPIRED', expiryDate: '2026-12-04' })],
      'EXPIRED',
    ],
    [
      'PENDING_REVIEW never enables',
      [doc('a', { status: 'PENDING_REVIEW', approvedAt: null })],
      'PENDING_REVIEW',
    ],
    [
      'pending that does not cover D is not pending for D',
      [doc('a', { status: 'PENDING_REVIEW', approvedAt: null, expiryDate: '2026-12-01' })],
      'EXPIRED',
    ],
    ['only rejected', [doc('a', { status: 'REJECTED', approvedAt: null })], 'REJECTED'],
    [
      'rejected doc issued after D only is MISSING',
      [doc('a', { status: 'REJECTED', approvedAt: null, issueDate: '2026-12-08' })],
      'MISSING',
    ],
    ['no documents', [], 'MISSING'],
    ['documents of another type are ignored', [doc('zzz')], 'MISSING'],
    [
      'an old expired doc plus a rejected one: EXPIRED wins over REJECTED',
      [doc('a', { expiryDate: '2026-11-15' }), doc('a', { status: 'REJECTED', approvedAt: null })],
      'EXPIRED',
    ],
    [
      'a valid doc wins over a rejected and an expired one',
      [
        doc('a', { status: 'REJECTED', approvedAt: null }),
        doc('a', { expiryDate: '2026-11-15' }),
        doc('a'),
      ],
      'OK',
    ],
    [
      'swept while pending (EXPIRED, never approved) is not valid',
      [doc('a', { status: 'EXPIRED', approvedAt: null, expiryDate: '2026-12-01' })],
      'EXPIRED',
    ],
  ];

  it.each(cases)('%s', (_name, docs, expected, date = D) => {
    const result = run(T, docs, date);
    expect(result.status === 'OK' ? 'OK' : result.reason).toBe(expected);
  });

  it('reports the longest expiry among the valid documents', () => {
    const result = run(T, [
      doc('a', { expiryDate: '2026-12-31' }),
      doc('a', { expiryDate: '2027-06-30' }),
    ]);
    expect(result).toMatchObject({ status: 'OK', expiryDate: '2027-06-30' });
  });

  it('has no reason when OK and no expiry when blocking', () => {
    expect(run(T, [doc('a')])).not.toHaveProperty('reason');
    expect(run(T, [])).not.toHaveProperty('expiryDate');
  });
});

describe('medical types', () => {
  const M = type('m', { isMedical: true });
  const fit = (extra: Partial<EligibilityDocument> = {}) =>
    doc('m', { medicalResult: 'FIT', ...extra });
  const unfit = (extra: Partial<EligibilityDocument> = {}) =>
    doc('m', { medicalResult: 'UNFIT', ...extra });

  it('FIT enables', () => {
    expect(run(M, [fit()]).status).toBe('OK');
  });

  it('UNFIT approved and in date blocks with MEDICAL_NOT_FIT', () => {
    expect(run(M, [unfit()])).toMatchObject({ status: 'BLOCKING', reason: 'MEDICAL_NOT_FIT' });
  });

  it('an UNFIT with a later expiry does not shadow a valid FIT', () => {
    const result = run(M, [fit({ expiryDate: '2026-12-31' }), unfit({ expiryDate: '2027-12-31' })]);
    expect(result).toMatchObject({ status: 'OK', expiryDate: '2026-12-31' });
  });

  it('UNFIT pending review is PENDING_REVIEW, not MEDICAL_NOT_FIT', () => {
    expect(run(M, [unfit({ status: 'PENDING_REVIEW', approvedAt: null })])).toMatchObject({
      reason: 'PENDING_REVIEW',
    });
  });

  it('an approved medical without a result never enables', () => {
    expect(run(M, [doc('m')]).status).toBe('BLOCKING');
  });

  it('an expired UNFIT is EXPIRED', () => {
    expect(run(M, [unfit({ expiryDate: '2026-12-01' })])).toMatchObject({ reason: 'EXPIRED' });
  });
});

describe('requiredTypes: the required set', () => {
  const art = type('art');
  const course = type('course', { mandatoryForAll: true });
  const policy = type('policy', { scope: 'COMPANY', mandatoryForAll: true });
  const all = [art, course, policy];

  it('is the union of the client requirements and the mandatory-for-all types, deduplicated', () => {
    const required = requiredTypes({ clientTypeIds: ['art', 'course'], types: all });
    expect(required.map((r) => [r.type.id, r.source])).toEqual([
      ['policy', 'MANDATORY'], // COMPANY scope first
      ['art', 'CLIENT'],
      ['course', 'BOTH'],
    ]);
  });

  it('applies a mandatory company type to every client, even one with no requirements', () => {
    expect(requiredTypes({ clientTypeIds: [], types: all }).map((r) => r.type.id)).toEqual([
      'policy',
      'course',
    ]);
  });

  it('an inactive type still blocks when the client requires it (supuesto 22)', () => {
    const old = type('old', { active: false });
    expect(requiredTypes({ clientTypeIds: ['old'], types: [old] }).map((r) => r.type.id)).toEqual([
      'old',
    ]);
  });

  it('an inactive mandatory-for-all type is ignored', () => {
    const off = type('off', { active: false, mandatoryForAll: true });
    expect(requiredTypes({ clientTypeIds: [], types: [off] })).toEqual([]);
  });

  it('an inactive mandatory type required by the client counts as a CLIENT requirement', () => {
    const off = type('off', { active: false, mandatoryForAll: true });
    expect(requiredTypes({ clientTypeIds: ['off'], types: [off] })[0]).toMatchObject({
      source: 'CLIENT',
    });
  });

  it('empty set', () => {
    expect(requiredTypes({ clientTypeIds: [], types: [art] })).toEqual([]);
  });
});

describe('summarizeEligibility', () => {
  const ctx = { date: D, endOfDay: END };
  const employeeType = type('e');
  const companyType = type('c', { scope: 'COMPANY' });
  const required = requiredTypes({ clientTypeIds: ['e', 'c'], types: [employeeType, companyType] });
  const evaluate = (employeeDocs: EligibilityDocument[], companyDocs: EligibilityDocument[]) => ({
    employeeResults: evaluateRequirements(
      required.filter((r) => r.type.scope === 'EMPLOYEE'),
      employeeDocs,
      ctx,
    ),
    companyResults: evaluateRequirements(
      required.filter((r) => r.type.scope === 'COMPANY'),
      companyDocs,
      ctx,
    ),
  });
  const active = { employeeActive: true, clientActive: true };

  it('is ELIGIBLE when every requirement is OK', () => {
    const r = summarizeEligibility({ ...active, ...evaluate([doc('e')], [doc('c')]) });
    expect(r).toMatchObject({
      eligible: true,
      status: 'ELIGIBLE',
      reason: null,
      blockedByCompany: false,
      blockingCount: 0,
    });
    expect(r.requirements.map((x) => x.documentTypeId)).toEqual(['c', 'e']);
  });

  it('a missing company document blocks the employee and flags blockedByCompany', () => {
    const r = summarizeEligibility({ ...active, ...evaluate([doc('e')], []) });
    expect(r).toMatchObject({
      eligible: false,
      status: 'INELIGIBLE',
      reason: 'MISSING',
      blockedByCompany: true,
      blockingCount: 1,
    });
  });

  it('an employee-scope block is not blockedByCompany', () => {
    const r = summarizeEligibility({ ...active, ...evaluate([], [doc('c')]) });
    expect(r).toMatchObject({ eligible: false, blockedByCompany: false, reason: 'MISSING' });
  });

  it('the top reason is the first blocking requirement (company first)', () => {
    const r = summarizeEligibility({
      ...active,
      ...evaluate([], [doc('c', { status: 'PENDING_REVIEW', approvedAt: null })]),
    });
    expect(r.reason).toBe('PENDING_REVIEW');
    expect(r.blockingCount).toBe(2);
  });

  it('an inactive employee is INELIGIBLE with EMPLOYEE_INACTIVE, an inactive client with CLIENT_INACTIVE', () => {
    const ok = evaluate([doc('e')], [doc('c')]);
    expect(
      summarizeEligibility({ employeeActive: false, clientActive: true, ...ok }),
    ).toMatchObject({
      eligible: false,
      reason: 'EMPLOYEE_INACTIVE',
    });
    expect(
      summarizeEligibility({ employeeActive: true, clientActive: false, ...ok }),
    ).toMatchObject({
      eligible: false,
      reason: 'CLIENT_INACTIVE',
    });
    expect(summarizeEligibility({ employeeActive: false, clientActive: false, ...ok }).reason).toBe(
      'EMPLOYEE_INACTIVE',
    );
  });

  it('an empty required set is ELIGIBLE', () => {
    expect(
      summarizeEligibility({ ...active, employeeResults: [], companyResults: [] }),
    ).toMatchObject({ eligible: true, requirements: [] });
  });
});
