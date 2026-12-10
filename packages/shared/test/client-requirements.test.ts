import { describe, expect, it } from 'vitest';
import {
  addClientRequirementBodySchema,
  clientRequirementParamsSchema,
  clientRequirementsParamsSchema,
} from '../src/index.js';

const ID_A = '3f2b6d0e-0000-4000-8000-000000000001';
const ID_B = '3f2b6d0e-0000-4000-8000-000000000002';

describe('addClientRequirementBodySchema', () => {
  it('accepts only a documentTypeId uuid', () => {
    expect(addClientRequirementBodySchema.parse({ documentTypeId: ID_A })).toEqual({
      documentTypeId: ID_A,
    });
    for (const bad of [
      {},
      { documentTypeId: 'nope' },
      { documentTypeId: ID_A, organizationId: ID_B },
      { documentTypeId: ID_A, clientId: ID_B },
    ]) {
      expect(addClientRequirementBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(
        false,
      );
    }
  });
});

describe('client requirement params', () => {
  it('validates the uuids of the path', () => {
    expect(clientRequirementsParamsSchema.parse({ clientId: ID_A })).toEqual({ clientId: ID_A });
    expect(clientRequirementParamsSchema.parse({ clientId: ID_A, documentTypeId: ID_B })).toEqual({
      clientId: ID_A,
      documentTypeId: ID_B,
    });
    expect(clientRequirementsParamsSchema.safeParse({ clientId: 'x' }).success).toBe(false);
    expect(
      clientRequirementParamsSchema.safeParse({ clientId: ID_A, documentTypeId: 'x' }).success,
    ).toBe(false);
  });
});
