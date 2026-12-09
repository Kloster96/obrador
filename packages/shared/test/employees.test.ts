import { describe, expect, it } from 'vitest';
import {
  createEmployeeBodySchema,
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
