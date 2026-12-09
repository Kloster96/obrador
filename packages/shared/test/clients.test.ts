import { describe, expect, it } from 'vitest';
import { createClientBodySchema, listClientsQuerySchema } from '../src/index.js';

describe('createClientBodySchema', () => {
  it('trims the name and stores the CUIT in canonical form', () => {
    expect(
      createClientBodySchema.parse({ name: '  Planta Norte S.A. ', taxId: '30123456789' }),
    ).toEqual({
      name: 'Planta Norte S.A.',
      taxId: '30-12345678-9',
    });
    expect(createClientBodySchema.parse({ name: 'Ab', taxId: '30-00000001-0' }).taxId).toBe(
      '30-00000001-0',
    );
  });

  it('rejects a malformed CUIT, a short name and unknown keys', () => {
    expect(createClientBodySchema.safeParse({ name: 'Planta', taxId: '30-123' }).success).toBe(
      false,
    );
    expect(createClientBodySchema.safeParse({ name: 'A', taxId: '30-12345678-9' }).success).toBe(
      false,
    );
    for (const extra of [{ organizationId: 'x' }, { active: false }, { id: 'x' }]) {
      const result = createClientBodySchema.safeParse({
        name: 'Planta',
        taxId: '30-12345678-9',
        ...extra,
      });
      expect(result.success, JSON.stringify(extra)).toBe(false);
    }
  });
});

describe('listClientsQuerySchema', () => {
  it('has pagination defaults and an optional active filter', () => {
    expect(listClientsQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(listClientsQuerySchema.parse({ active: 'false', limit: '500' })).toEqual({
      page: 1,
      limit: 100,
      active: false,
    });
  });

  it('rejects unknown query keys and a non-boolean active', () => {
    expect(listClientsQuerySchema.safeParse({ organizationId: 'x' }).success).toBe(false);
    expect(listClientsQuerySchema.safeParse({ active: 'maybe' }).success).toBe(false);
  });
});
