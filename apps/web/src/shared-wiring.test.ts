import { describe, expect, it } from 'vitest';
import { ROLES } from '@obrador/shared';

describe('web smoke test', () => {
  it('can import the shared workspace package', () => {
    expect(ROLES.SUPERVISOR).toBe('SUPERVISOR');
  });
});
