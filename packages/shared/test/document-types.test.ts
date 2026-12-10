import { describe, expect, it } from 'vitest';
import {
  createDocumentTypeBodySchema,
  listDocumentTypesQuerySchema,
  updateDocumentTypeBodySchema,
} from '../src/index.js';

describe('createDocumentTypeBodySchema', () => {
  it('applies the defaults: reviewed, not mandatory for all, not medical, no fixed validity', () => {
    expect(createDocumentTypeBodySchema.parse({ name: ' ART ', scope: 'EMPLOYEE' })).toEqual({
      name: 'ART',
      scope: 'EMPLOYEE',
      requiresReview: true,
      mandatoryForAll: false,
      isMedical: false,
    });
  });

  it('accepts every field and a positive whole number of validity days', () => {
    expect(
      createDocumentTypeBodySchema.parse({
        name: 'Apto médico',
        scope: 'EMPLOYEE',
        defaultValidityDays: 365,
        requiresReview: false,
        mandatoryForAll: true,
        isMedical: true,
      }),
    ).toEqual({
      name: 'Apto médico',
      scope: 'EMPLOYEE',
      defaultValidityDays: 365,
      requiresReview: false,
      mandatoryForAll: true,
      isMedical: true,
    });
    expect(createDocumentTypeBodySchema.parse({ name: 'Seguro', scope: 'COMPANY' }).scope).toBe(
      'COMPANY',
    );
  });

  it('rejects a bad scope, a short name and non-positive or fractional validity', () => {
    const ok = { name: 'ART', scope: 'EMPLOYEE' };
    for (const bad of [
      { ...ok, scope: 'ORGANIZATION' },
      { ...ok, name: 'A' },
      { scope: 'EMPLOYEE' },
      { ...ok, defaultValidityDays: 0 },
      { ...ok, defaultValidityDays: -5 },
      { ...ok, defaultValidityDays: 1.5 },
      { ...ok, defaultValidityDays: 100000 },
    ]) {
      expect(createDocumentTypeBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('rejects unknown keys (organizationId, active, id)', () => {
    for (const extra of [{ organizationId: 'x' }, { active: false }, { id: 'x' }]) {
      const result = createDocumentTypeBodySchema.safeParse({
        name: 'ART',
        scope: 'EMPLOYEE',
        ...extra,
      });
      expect(result.success, JSON.stringify(extra)).toBe(false);
    }
  });
});

describe('updateDocumentTypeBodySchema', () => {
  it('accepts a partial body and null to clear the validity', () => {
    expect(updateDocumentTypeBodySchema.parse({ name: ' Nuevo ' })).toEqual({ name: 'Nuevo' });
    expect(updateDocumentTypeBodySchema.parse({ defaultValidityDays: null })).toEqual({
      defaultValidityDays: null,
    });
    expect(
      updateDocumentTypeBodySchema.parse({ requiresReview: false, mandatoryForAll: true }),
    ).toEqual({ requiresReview: false, mandatoryForAll: true });
  });

  it('is immutable for scope, isMedical and active, and rejects an empty body', () => {
    for (const bad of [
      {},
      { scope: 'COMPANY' },
      { isMedical: true },
      { active: false },
      { organizationId: 'x' },
      { defaultValidityDays: 0 },
    ]) {
      expect(updateDocumentTypeBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('listDocumentTypesQuerySchema', () => {
  it('has pagination defaults and optional scope and active filters', () => {
    expect(listDocumentTypesQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(listDocumentTypesQuerySchema.parse({ scope: 'COMPANY', active: 'true' })).toEqual({
      page: 1,
      limit: 20,
      scope: 'COMPANY',
      active: true,
    });
  });

  it('rejects an unknown scope and unknown keys', () => {
    expect(listDocumentTypesQuerySchema.safeParse({ scope: 'NOPE' }).success).toBe(false);
    expect(listDocumentTypesQuerySchema.safeParse({ organizationId: 'x' }).success).toBe(false);
  });
});
