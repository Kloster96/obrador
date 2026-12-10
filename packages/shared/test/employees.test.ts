import { describe, expect, it } from 'vitest';
import {
  createEmployeeBodySchema,
  dniMatchesCuil,
  listEmployeesQuerySchema,
  updateEmployeeBodySchema,
} from '../src/index.js';

const valid = {
  fileNumber: ' L-0001 ',
  firstName: ' Juan ',
  lastName: 'Pérez',
  dni: '12.345.678',
  cuil: '20123456786',
  category: 'Oficial',
  position: 'Soldador',
  hireDate: '2026-03-15',
};

describe('createEmployeeBodySchema', () => {
  it('trims text and stores DNI and CUIL in canonical form; the supervisor is optional', () => {
    expect(createEmployeeBodySchema.parse(valid)).toEqual({
      ...valid,
      fileNumber: 'L-0001',
      firstName: 'Juan',
      dni: '12345678',
      cuil: '20-12345678-6',
    });
    const sup = '3f2b6d0e-0000-4000-8000-000000000009';
    expect(createEmployeeBodySchema.parse({ ...valid, supervisorId: sup }).supervisorId).toBe(sup);
    expect(
      createEmployeeBodySchema.parse({ ...valid, supervisorId: null }).supervisorId,
    ).toBeNull();
  });

  it('rejects a CUIL with a wrong check digit and a malformed DNI', () => {
    expect(createEmployeeBodySchema.safeParse({ ...valid, cuil: '20-12345678-5' }).success).toBe(
      false,
    );
    expect(createEmployeeBodySchema.safeParse({ ...valid, dni: '123' }).success).toBe(false);
  });

  it('rejects a DNI that is not the number inside the CUIL, without echoing either value', () => {
    // 27-23456789-1 is a valid CUIL, but its number is 23456789, not 12345678.
    const result = createEmployeeBodySchema.safeParse({ ...valid, cuil: '27-23456789-1' });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toEqual(['dni']);
    const issues = JSON.stringify(result.error?.issues);
    expect(issues).not.toContain('23456789');
    expect(issues).not.toContain('12345678');
  });

  it('accepts a 7-digit DNI against its zero-padded CUIL number', () => {
    // The DNI 7654321 is padded to 07654321 inside the CUIL.
    const cuil = '20-07654321-7';
    expect(createEmployeeBodySchema.safeParse({ ...valid, dni: '7.654.321', cuil }).success).toBe(
      true,
    );
  });

  it('rejects impossible dates, a missing field and a non-uuid supervisor', () => {
    for (const bad of [
      { ...valid, hireDate: '2026-02-30' },
      { ...valid, hireDate: '15/03/2026' },
      { ...valid, supervisorId: 'nope' },
      { ...valid, category: '' },
    ]) {
      expect(createEmployeeBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const missing: Record<string, unknown> = { ...valid };
    delete missing.fileNumber;
    expect(createEmployeeBodySchema.safeParse(missing).success).toBe(false);
  });

  it('rejects unknown keys (organizationId, active, id): mass assignment', () => {
    for (const extra of [
      { organizationId: 'x' },
      { active: false },
      { id: 'x' },
      { role: 'ADMIN' },
    ]) {
      expect(createEmployeeBodySchema.safeParse({ ...valid, ...extra }).success).toBe(false);
    }
  });
});

describe('dniMatchesCuil', () => {
  it('compares the DNI, zero-padded to 8 digits, with the 8 middle digits of the CUIL', () => {
    expect(dniMatchesCuil('12345678', '20-12345678-6')).toBe(true);
    expect(dniMatchesCuil('7654321', '20-07654321-7')).toBe(true);
    expect(dniMatchesCuil('12345679', '20-12345678-6')).toBe(false);
    expect(dniMatchesCuil('2345678', '20-12345678-6')).toBe(false);
  });
});

describe('updateEmployeeBodySchema', () => {
  it('accepts a partial body, normalizes it and allows unassigning the supervisor', () => {
    expect(updateEmployeeBodySchema.parse({ position: ' Capataz ' })).toEqual({
      position: 'Capataz',
    });
    expect(updateEmployeeBodySchema.parse({ supervisorId: null })).toEqual({ supervisorId: null });
    expect(updateEmployeeBodySchema.parse({ cuil: '27234567891' })).toEqual({
      cuil: '27-23456789-1',
    });
  });

  it('rejects a DNI and a CUIL sent together that do not match', () => {
    expect(
      updateEmployeeBodySchema.safeParse({ dni: '12345678', cuil: '27234567891' }).success,
    ).toBe(false);
    expect(
      updateEmployeeBodySchema.safeParse({ dni: '23456789', cuil: '27234567891' }).success,
    ).toBe(true);
  });

  it('rejects an empty body and keys that PATCH must never touch', () => {
    expect(updateEmployeeBodySchema.safeParse({}).success).toBe(false);
    for (const bad of [{ active: false }, { organizationId: 'x' }, { id: 'x' }]) {
      expect(updateEmployeeBodySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('listEmployeesQuerySchema', () => {
  it('has pagination defaults and optional active, supervisorId and search filters', () => {
    expect(listEmployeesQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(
      listEmployeesQuerySchema.parse({
        active: 'true',
        supervisorId: '3f2b6d0e-0000-4000-8000-000000000009',
        search: '  juan perez ',
      }),
    ).toMatchObject({ active: true, search: 'juan perez' });
  });

  it('rejects an empty search, a non-uuid supervisor and unknown keys', () => {
    for (const bad of [{ search: '   ' }, { supervisorId: 'x' }, { organizationId: 'x' }]) {
      expect(listEmployeesQuerySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
